import type { EnvelopeActor } from '@/contract/actor.js'
import { type EnvelopeTest, encodePayload } from '@/contract/envelope.js'
import type {
	EventBridgeEvent,
	S3EventDetail,
	S3Object,
	SQSEvent,
} from '@/workers/aws/aws.types.js'

/**
 * The events AWS delivers to a function, built from the same constants the
 * AWS adapter recognises them by. The adapter reads them, the generated
 * schedule and the testing invoker write them: one file, so a test never
 * sends a shape the deployed function would not receive.
 */

/** EventBridge source of a Scheduler run. */
export const SCHEDULER_SOURCE = 'aws.scheduler'

/** EventBridge source of a scheduled rule — read as a `schedule` like Scheduler's. */
export const SCHEDULED_RULE_SOURCE = 'aws.events'

/** EventBridge source of S3 object events. */
export const S3_SOURCE = 'aws.s3'

/** `eventSource` of every record in an SQS batch. */
export const SQS_EVENT_SOURCE = 'aws:sqs'

/** `detail-type` the generated schedule sends. */
export const SCHEDULED_EVENT_DETAIL_TYPE = 'Scheduled Event'

/** `detail-type` of an S3 object event. */
export const S3_OBJECT_CREATED_DETAIL_TYPE = 'Object Created'

/**
 * A domain event as the bus delivers it: the publisher's `encodePayload`
 * output, parsed back by EventBridge into `detail`.
 */
export function publishedEventOf(input: {
	/** The actor block the publisher would read off its context. */
	actor?: EnvelopeActor
	correlationId?: string
	data: unknown
	event: string
	id: string
	source: string
	/** The test the event is sent for; the handler runs inside it. */
	test?: EnvelopeTest
	time: string
}): EventBridgeEvent & {
	time: string
} {
	return {
		detail: JSON.parse(
			encodePayload(input.data, {
				actor: input.actor,
				correlationId: input.correlationId,
				publishedAt: input.time,
				test: input.test,
			}),
		),
		'detail-type': input.event,
		id: input.id,
		source: input.source,
		time: input.time,
	}
}

/**
 * What Scheduler delivers to a `schedule` function: the generated schedule's
 * input, verbatim. The payload is plain JSON, not the publisher's envelope.
 */
export function scheduledEventOf(input: {
	id: string
	payload: unknown
	/** A schedule a test sends: its payload then travels in the envelope, which carries the mark. */
	test?: EnvelopeTest
	time: string
}): EventBridgeEvent & {
	time: string
} {
	return {
		detail: input.test
			? JSON.parse(
					encodePayload(input.payload, {
						test: input.test,
					}),
				)
			: input.payload,
		'detail-type': SCHEDULED_EVENT_DETAIL_TYPE,
		id: input.id,
		source: SCHEDULER_SOURCE,
		time: input.time,
	}
}

/** An S3 object event as the default bus delivers it (`source: aws.s3`). */
export function s3EventOf(input: {
	file: S3Object
	id: string
	time: string
}): EventBridgeEvent & {
	time: string
} {
	const detail: S3EventDetail = {
		bucket: {
			name: input.file.bucket,
		},
		object: {
			etag: input.file.eTag,
			key: input.file.key,
			size: input.file.size,
		},
	}
	return {
		detail,
		'detail-type': S3_OBJECT_CREATED_DETAIL_TYPE,
		id: input.id,
		source: S3_SOURCE,
		time: input.time,
	}
}

/**
 * One EventBridge event as the handler's queue delivers it: an SQS batch of
 * one record whose body is the event, on its first delivery.
 */
export function queuedEventOf(input: {
	event: EventBridgeEvent
	messageId: string
}): SQSEvent {
	return {
		Records: [
			{
				attributes: {
					ApproximateReceiveCount: '1',
				},
				body: JSON.stringify(input.event),
				eventSource: SQS_EVENT_SOURCE,
				messageId: input.messageId,
			},
		],
	}
}
