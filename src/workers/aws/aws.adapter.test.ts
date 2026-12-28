import superjson from 'superjson'
import { describe, expect, it } from 'vitest'

import { AwsServerlessAdapter } from '@/workers/aws/aws.adapter.js'
import type { EventBridgeEvent, SQSRecord } from '@/workers/aws/aws.types.js'

const adapter = new AwsServerlessAdapter()

const NOT_ENVELOPE =
	'SQS body is not an EventBridge envelope — only the bus rule may feed this queue'

function envelope(
	source: string,
	detail: unknown,
	detailType = 'order.created',
): EventBridgeEvent {
	return {
		detail,
		'detail-type': detailType,
		id: 'eb-1',
		source,
	}
}

function sqsRecord(
	body: unknown,
	messageId = 'msg-1',
	receiveCount?: string,
): SQSRecord {
	return {
		...(receiveCount !== undefined && {
			attributes: {
				ApproximateReceiveCount: receiveCount,
			},
		}),
		body: typeof body === 'string' ? body : JSON.stringify(body),
		eventSource: 'aws:sqs',
		messageId,
	}
}

function s3Envelope(key: string) {
	return envelope(
		'aws.s3',
		{
			bucket: {
				name: 'dev-acme-files-a1b2c3',
			},
			object: {
				etag: 'etag-1',
				key,
				size: 42,
			},
		},
		'Object Created',
	)
}

describe('AwsServerlessAdapter', () => {
	describe('direct EventBridge', () => {
		it('parses a bus event as eventbridge, its detail as the body', () => {
			expect(
				adapter.parseEvent(
					envelope('orders-api', {
						orderId: '1',
					}),
				),
			).toEqual({
				records: [
					{
						body: {
							orderId: '1',
						},
						eventName: 'order.created',
						recordId: 'eb-1',
					},
				],
				source: 'eventbridge',
			})
		})

		it.each([
			'aws.scheduler',
			'aws.events',
		])('classifies %s as schedule', (source) => {
			expect(adapter.parseEvent(envelope(source, {}))?.source).toBe('schedule')
		})

		it('decodes the publisher envelope and keeps the correlation id', () => {
			const detail = JSON.parse(
				superjson.stringify({
					data: {
						at: new Date(0),
					},
					turystack: {
						correlation_id: 'corr-1',
						version: 2,
					},
				}),
			)

			const [record] = adapter.parseEvent(
				envelope('orders-api', detail),
			)!.records

			expect(record.body).toEqual({
				at: new Date(0),
			})
			expect(record.correlationId).toBe('corr-1')
		})

		it('names the event by its detail-type, but not a schedule', () => {
			expect(
				adapter.parseEvent(envelope('orders-api', {}, 'iam.user_signed_up'))!
					.records[0].eventName,
			).toBe('iam.user_signed_up')
			expect(
				adapter.parseEvent(envelope('aws.scheduler', {}, 'Scheduled Event'))!
					.records[0].eventName,
			).toBeUndefined()
		})

		it('carries no attempt: a direct invocation has no retry counter', () => {
			expect(
				adapter.parseEvent(envelope('orders-api', {}))?.records[0].attempt,
			).toBeUndefined()
		})

		it('treats a direct aws.s3 event as eventbridge (S3 always comes through a queue)', () => {
			expect(adapter.parseEvent(s3Envelope('a.png'))?.source).toBe(
				'eventbridge',
			)
		})
	})

	describe('SQS', () => {
		it('unwraps the EventBridge envelope in each body as eventbridge-sqs', () => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord(
							envelope('orders-api', {
								orderId: '1',
							}),
							'msg-1',
							'1',
						),
						sqsRecord(
							envelope('orders-api', {
								orderId: '2',
							}),
							'msg-2',
							'3',
						),
					],
				}),
			).toEqual({
				records: [
					{
						attempt: 1,
						body: {
							orderId: '1',
						},
						deliveryId: 'eb-1',
						eventName: 'order.created',
						recordId: 'msg-1',
					},
					{
						attempt: 3,
						body: {
							orderId: '2',
						},
						deliveryId: 'eb-1',
						eventName: 'order.created',
						recordId: 'msg-2',
					},
				],
				source: 'eventbridge-sqs',
			})
		})

		it('decodes the publisher envelope inside the detail', () => {
			const [record] = adapter.parseEvent({
				Records: [
					sqsRecord(
						envelope('orders-api', {
							data: {
								orderId: '1',
							},
							turystack: {
								correlation_id: 'corr-2',
								version: 2,
							},
						}),
					),
				],
			})!.records

			expect(record).toEqual({
				attempt: undefined,
				body: {
					orderId: '1',
				},
				correlationId: 'corr-2',
				deliveryId: 'eb-1',
				eventName: 'order.created',
				recordId: 'msg-1',
			})
		})

		it('marks a publisher envelope of another version as a record error', () => {
			const [record] = adapter.parseEvent({
				Records: [
					sqsRecord(
						envelope('orders-api', {
							data: {
								orderId: '1',
							},
							turystack: {
								correlationId: 'corr-2',
								version: 1,
							},
						}),
					),
				],
			})!.records

			expect(record.error).toMatch(
				/^turystack envelope version 1 is not supported/,
			)
			expect(record.correlationId).toBeUndefined()
		})

		it('maps an aws.s3 envelope to S3 with { bucket, key, size, eTag }', () => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord(s3Envelope('avatars/a b.png'), 'msg-1', '2'),
						sqsRecord(s3Envelope('avatars/c.png'), 'msg-2'),
					],
				}),
			).toEqual({
				records: [
					{
						attempt: 2,
						body: {
							bucket: 'dev-acme-files-a1b2c3',
							eTag: 'etag-1',
							key: 'avatars/a b.png',
							size: 42,
						},
						deliveryId: 'eb-1',
						recordId: 'msg-1',
					},
					{
						attempt: undefined,
						body: {
							bucket: 'dev-acme-files-a1b2c3',
							eTag: 'etag-1',
							key: 'avatars/c.png',
							size: 42,
						},
						deliveryId: 'eb-1',
						recordId: 'msg-2',
					},
				],
				source: 's3',
			})
		})

		it('leaves size and eTag undefined when S3 omits them (deletes)', () => {
			const [record] = adapter.parseEvent({
				Records: [
					sqsRecord(
						envelope(
							'aws.s3',
							{
								bucket: {
									name: 'b',
								},
								object: {
									key: 'gone.txt',
								},
							},
							'Object Deleted',
						),
					),
				],
			})!.records

			expect(record.body).toEqual({
				bucket: 'b',
				eTag: undefined,
				key: 'gone.txt',
				size: undefined,
			})
		})

		it('marks a non-JSON body as an error, still eventbridge-sqs', () => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord('not json'),
					],
				}),
			).toEqual({
				records: [
					{
						attempt: undefined,
						body: 'not json',
						error: NOT_ENVELOPE,
						recordId: 'msg-1',
					},
				],
				source: 'eventbridge-sqs',
			})
		})

		it('marks JSON that is not an envelope as an error, keeping the body', () => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord({
							orderId: '1',
						}),
					],
				})?.records[0],
			).toEqual({
				attempt: undefined,
				body: {
					orderId: '1',
				},
				error: NOT_ENVELOPE,
				recordId: 'msg-1',
			})
		})

		it('marks an aws.s3 envelope with a null detail as a record error', () => {
			const parsed = adapter.parseEvent({
				Records: [
					sqsRecord(envelope('aws.s3', null), 'msg-1'),
					sqsRecord(s3Envelope('ok.png'), 'msg-2'),
				],
			})

			expect(parsed?.source).toBe('s3')
			expect(parsed?.records[0]).toEqual({
				attempt: undefined,
				body: null,
				deliveryId: 'eb-1',
				error: 'S3 event without bucket name or object key',
				recordId: 'msg-1',
			})
			expect(parsed?.records[1].error).toBeUndefined()
		})

		it.each([
			[
				'no object key',
				{
					bucket: {
						name: 'b',
					},
					object: {},
				},
			],
			[
				'a numeric key',
				{
					bucket: {
						name: 'b',
					},
					object: {
						key: 1,
					},
				},
			],
			[
				'no bucket',
				{
					object: {
						key: 'k',
					},
				},
			],
		])(
			'marks an S3 detail with %s, carrying the raw detail',
			(_label, detail) => {
				const [record] = adapter.parseEvent({
					Records: [
						sqsRecord(envelope('aws.s3', detail, 'Object Created')),
					],
				})!.records

				expect(record.error).toBe('S3 event without bucket name or object key')
				expect(record.body).toEqual(detail)
			},
		)

		it('marks only the bad record of a batch', () => {
			const records = adapter.parseEvent({
				Records: [
					sqsRecord(envelope('orders-api', {}), 'msg-1'),
					sqsRecord(
						{
							'detail-type': 'x',
						},
						'msg-2',
					),
				],
			})!.records

			expect(records.map((record) => record.error)).toEqual([
				undefined,
				NOT_ENVELOPE,
			])
		})

		it('names the source after the first record', () => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord(s3Envelope('a.png')),
						sqsRecord('raw', 'msg-2'),
					],
				})?.source,
			).toBe('s3')
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord('raw'),
						sqsRecord(s3Envelope('a.png'), 'msg-2'),
					],
				})?.source,
			).toBe('eventbridge-sqs')
		})

		it.each([
			[
				'3',
				3,
			],
			[
				'1',
				1,
			],
			[
				'not-a-number',
				undefined,
			],
			[
				'',
				undefined,
			],
		])('reads attempt from ApproximateReceiveCount %j', (count, attempt) => {
			expect(
				adapter.parseEvent({
					Records: [
						sqsRecord(s3Envelope('a.png'), 'msg-1', count),
					],
				})?.records[0].attempt,
			).toBe(attempt)
		})
	})

	describe('unrecognized events', () => {
		it.each([
			[
				'null',
				null,
			],
			[
				'a string',
				'event',
			],
			[
				'a number',
				1,
			],
			[
				'an empty object',
				{},
			],
			[
				'empty Records',
				{
					Records: [],
				},
			],
			[
				'an SNS notification',
				{
					Records: [
						{
							EventSource: 'aws:sns',
							Sns: {
								Message: '{}',
								MessageId: 'sns-1',
							},
						},
					],
				},
			],
			[
				"S3's native notification",
				{
					Records: [
						{
							eventSource: 'aws:s3',
							s3: {
								bucket: {
									name: 'b',
								},
								object: {
									key: 'k',
								},
							},
						},
					],
				},
			],
			[
				'an envelope without detail',
				{
					'detail-type': 'x',
					source: 'y',
				},
			],
		])('returns null for %s', (_label, event) => {
			expect(adapter.parseEvent(event)).toBeNull()
		})
	})

	describe('formatResponse', () => {
		it.each([
			'eventbridge-sqs',
			's3',
		] as const)('returns batchItemFailures for %s', (source) => {
			expect(
				adapter.formatResponse(source, [
					'msg-1',
					'msg-2',
				]),
			).toEqual({
				batchItemFailures: [
					{
						itemIdentifier: 'msg-1',
					},
					{
						itemIdentifier: 'msg-2',
					},
				],
			})
		})

		it.each([
			'eventbridge-sqs',
			's3',
		] as const)('returns undefined for %s without failures', (source) => {
			expect(adapter.formatResponse(source, [])).toBeUndefined()
		})

		it.each([
			'eventbridge',
			'schedule',
		] as const)(
			'returns undefined for %s, which cannot report partial failures',
			(source) => {
				expect(
					adapter.formatResponse(source, [
						'eb-1',
					]),
				).toBeUndefined()
			},
		)
	})
})
