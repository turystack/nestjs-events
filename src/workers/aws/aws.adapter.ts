import { Injectable } from '@nestjs/common'

import { decodePayload } from '@/contract/envelope.js'
import { toTableRecord } from '@/workers/aws/aws.dynamodb.js'
import {
	S3_SOURCE,
	SCHEDULED_RULE_SOURCE,
	SCHEDULER_SOURCE,
	SQS_EVENT_SOURCE,
} from '@/workers/aws/aws.envelope.js'
import type {
	AwsEventSource,
	DynamoDBStreamEvent,
	EventBridgeEvent,
	S3EventDetail,
	S3Object,
	SQSBatchResponse,
	SQSEvent,
	SQSRecord,
} from '@/workers/aws/aws.types.js'
import type { TableRecord } from '@/workers/stream/stream.types.js'
import type {
	ParsedEvent,
	ParsedRecord,
	ServerlessAdapter,
} from '@/workers/workers.adapter.interface.js'
import { canonicalSource } from '@/workers/workers.source.js'
import type { EventSource } from '@/workers/workers.types.js'

/** EventBridge sources that mean a scheduled trigger rather than a domain event. */
const SCHEDULE_SOURCES = new Set([
	SCHEDULED_RULE_SOURCE,
	SCHEDULER_SOURCE,
])

/**
 * Sources that can report partial failures: those delivered through an SQS
 * queue, and the DynamoDB stream (its event source mapping has
 * `ReportBatchItemFailures` on).
 */
const PARTIAL_SOURCES = new Set<EventSource>([
	'dynamodb-stream',
	'eventbridge-sqs',
	's3',
])

function isEventBridgeEnvelope(value: unknown): value is EventBridgeEvent {
	return (
		typeof value === 'object' &&
		value !== null &&
		'detail-type' in value &&
		'detail' in value
	)
}

/**
 * Whether a stream's item is a test's: `is_test` is on every item the
 * repository of `@turystack/nestjs-database` writes.
 */
function isTestItem({ after, before, decode }: TableRecord): boolean {
	const mark = (after ?? before)?.is_test

	return mark !== undefined && decode(mark) === true
}

/** Whether `event` is a batch of `Records` from `eventSource`. */
function isRecordsOf(event: object, eventSource: string): boolean {
	const records = (event as Record<string, unknown>).Records
	const isArray = Array.isArray(records)
	if (!isArray) {
		return false
	}
	return (
		records.length > 0 &&
		(records[0] as Record<string, unknown>).eventSource === eventSource
	)
}

function isSqsEvent(event: object): event is SQSEvent {
	return isRecordsOf(event, SQS_EVENT_SOURCE)
}

function isStreamEvent(event: object): event is DynamoDBStreamEvent {
	return isRecordsOf(event, 'aws:dynamodb')
}

/** `{ bucket, key, size, eTag }` from the S3 detail EventBridge carries; `undefined` when it has neither. */
function s3ObjectOf(detail: unknown): S3Object | undefined {
	const { bucket, object } = (detail ?? {}) as Partial<S3EventDetail>
	if (typeof bucket?.name !== 'string' || typeof object?.key !== 'string') {
		return undefined
	}
	return {
		bucket: bucket.name,
		eTag: object.etag,
		key: object.key,
		size: object.size,
	}
}

/**
 * AWS Lambda adapter. Every source arrives through EventBridge, either as the
 * event itself or as the body of an SQS record:
 *
 * - direct EventBridge event → `eventbridge`, or `schedule` for Scheduler
 *   and scheduled rules (`aws.scheduler` / `aws.events`)
 * - SQS record holding an EventBridge envelope → `eventbridge-sqs`, or `s3`
 *   when the envelope comes from `aws.s3`
 *
 * And the one source that does not: a batch of DynamoDB stream records →
 * `dynamodb-stream`, each decoded into a `TableRecord`.
 *
 * Unrecognized events return `null` (logged and skipped by the factory).
 */
@Injectable()
export class AwsServerlessAdapter implements ServerlessAdapter {
	parseEvent(event: unknown): ParsedEvent | null {
		if (!event || typeof event !== 'object') {
			return null
		}

		const sqsEvent = isSqsEvent(event)

		if (sqsEvent) {
			return this._parseSqs(event)
		}

		const streamEvent = isStreamEvent(event)

		if (streamEvent) {
			return this._parseStream(event)
		}

		const eventBridgeEnvelope = isEventBridgeEnvelope(event)

		if (eventBridgeEnvelope) {
			return this._parseEventBridge(event)
		}

		return null
	}

	formatResponse(source: EventSource, failedRecordIds: string[]): unknown {
		// a deprecated uppercase name reports like its lowercase twin
		const reportsPartialFailures = PARTIAL_SOURCES.has(canonicalSource(source))

		if (reportsPartialFailures && failedRecordIds.length > 0) {
			return {
				batchItemFailures: failedRecordIds.map((id) => ({
					itemIdentifier: id,
				})),
			} satisfies SQSBatchResponse
		}

		return undefined
	}

	/**
	 * Delivery count reported by SQS, `1` on the first attempt.
	 *
	 * Only SQS reports it: a direct EventBridge invocation has no retry
	 * counter, so those records carry no attempt and a handler must not assume
	 * one.
	 */
	private _attemptOf(record: SQSRecord): number | undefined {
		const raw = record.attributes?.ApproximateReceiveCount

		if (!raw) {
			return undefined
		}

		const parsed = Number.parseInt(raw, 10)

		const isFiniteCount = Number.isFinite(parsed)

		return isFiniteCount ? parsed : undefined
	}

	/**
	 * One SQS record. The body is the EventBridge envelope the rule delivered;
	 * anything else (not JSON, not an envelope) did not come from the rule, so
	 * the record is marked failed — never handed to the handler, retried, and
	 * parked in the DLQ.
	 */
	private _parseSqsRecord(record: SQSRecord): {
		record: ParsedRecord
		s3: boolean
	} {
		let parsedBody: unknown
		try {
			parsedBody = JSON.parse(record.body)
		} catch {
			parsedBody = record.body
		}
		const body = parsedBody

		const base = {
			attempt: this._attemptOf(record),
			recordId: record.messageId,
		}

		const bodyIsEnvelope = isEventBridgeEnvelope(body)

		if (!bodyIsEnvelope) {
			return {
				record: {
					...base,
					body,
					error:
						'SQS body is not an EventBridge envelope — only the bus rule may feed this queue',
				},
				s3: false,
			}
		}

		const delivered = {
			...base,
			...(typeof body.id === 'string' &&
				body.id !== '' && {
					deliveryId: body.id,
				}),
		}

		if (body.source === S3_SOURCE) {
			const file = s3ObjectOf(body.detail)
			return {
				record: {
					...delivered,
					body: file ?? body.detail,
					...(!file && {
						error: 'S3 event without bucket name or object key',
					}),
				},
				s3: true,
			}
		}

		return {
			record: {
				...delivered,
				...decodePayload(body.detail),
				eventName: body['detail-type'],
			},
			s3: false,
		}
	}

	private _parseSqs(event: SQSEvent): ParsedEvent {
		const parsed = event.Records.map((record) => this._parseSqsRecord(record))

		return {
			records: parsed.map((item) => item.record),
			// a queue is fed by one rule, so its records share a source; the
			// first one names it
			source: (parsed[0].s3
				? 's3'
				: 'eventbridge-sqs') satisfies AwsEventSource,
		}
	}

	/**
	 * A stream batch. The record id is the `SequenceNumber` — what
	 * `batchItemFailures` names for a stream. A record that cannot be decoded
	 * is marked failed and keeps its raw form as the body.
	 */
	private _parseStream(event: DynamoDBStreamEvent): ParsedEvent {
		return {
			ordered: true,
			records: event.Records.map((record): ParsedRecord => {
				const recordId = record.dynamodb?.SequenceNumber
				try {
					const body = toTableRecord(record)

					return {
						body,
						recordId,
						...(isTestItem(body) && {
							test: {},
						}),
					}
				} catch (error) {
					return {
						body: record,
						error: (error as Error).message,
						recordId,
					}
				}
			}),
			source: 'dynamodb-stream' satisfies AwsEventSource,
		}
	}

	private _parseEventBridge(event: EventBridgeEvent): ParsedEvent {
		const isScheduled = SCHEDULE_SOURCES.has(event.source)

		return {
			records: [
				{
					...decodePayload(event.detail),
					...(!isScheduled && {
						eventName: event['detail-type'],
					}),
					recordId: event.id,
				},
			],
			source: isScheduled ? 'schedule' : 'eventbridge',
		}
	}
}
