import { describe, expect, it } from 'vitest'

import { AwsServerlessAdapter } from '@/workers/aws/aws.adapter.js'
import {
	toTableRecord,
	unmarshall,
	unmarshallValue,
} from '@/workers/aws/aws.dynamodb.js'
import type {
	AttributeValue,
	DynamoDBStreamRecord,
} from '@/workers/aws/aws.types.js'

/** A raw stream record as the event source mapping delivers it. */
function record(
	eventName: 'INSERT' | 'MODIFY' | 'REMOVE',
	images: {
		NewImage?: Record<string, AttributeValue>
		OldImage?: Record<string, AttributeValue>
	},
	extra: Partial<DynamoDBStreamRecord> = {},
): DynamoDBStreamRecord {
	return {
		dynamodb: {
			ApproximateCreationDateTime: 1761900000,
			Keys: {
				order_id: {
					S: 'o-1',
				},
			},
			SequenceNumber: '100000000000000000001',
			...images,
		},
		eventName,
		eventSource: 'aws:dynamodb',
		...extra,
	}
}

const IMAGE = {
	name: {
		S: 'Ada',
	},
	order_id: {
		S: 'o-1',
	},
}

describe('unmarshallValue', () => {
	it.each([
		[
			{
				S: 'text',
			},
			'text',
		],
		[
			{
				N: '42',
			},
			42,
		],
		[
			{
				N: '-1.5',
			},
			-1.5,
		],
		[
			{
				BOOL: false,
			},
			false,
		],
		[
			{
				NULL: true,
			},
			null,
		],
	] as [
		AttributeValue,
		unknown,
	][])('%j → %j', (value, expected) => {
		expect(unmarshallValue(value)).toEqual(expected)
	})

	it('decodes nested maps and lists', () => {
		expect(
			unmarshallValue({
				M: {
					items: {
						L: [
							{
								S: 'a',
							},
							{
								N: '2',
							},
							{
								M: {
									ok: {
										BOOL: true,
									},
								},
							},
						],
					},
				},
			}),
		).toEqual({
			items: [
				'a',
				2,
				{
					ok: true,
				},
			],
		})
	})

	it('decodes string, number and binary sets as Set', () => {
		expect(
			unmarshallValue({
				SS: [
					'a',
					'b',
				],
			}),
		).toEqual(
			new Set([
				'a',
				'b',
			]),
		)
		expect(
			unmarshallValue({
				NS: [
					'1',
					'2',
				],
			}),
		).toEqual(
			new Set([
				1,
				2,
			]),
		)
		expect(
			unmarshallValue({
				BS: [
					'AQI=',
				],
			}),
		).toEqual(
			new Set([
				new Uint8Array([
					1,
					2,
				]),
			]),
		)
	})

	it('decodes base64 binary to Uint8Array and keeps a Uint8Array as is', () => {
		const decoded = unmarshallValue({
			B: 'AQID',
		})
		expect(decoded).toBeInstanceOf(Uint8Array)
		expect(Array.from(decoded as Uint8Array)).toEqual([
			1,
			2,
			3,
		])
		const bytes = new Uint8Array([
			9,
		])
		expect(
			unmarshallValue({
				B: bytes,
			}),
		).toBe(bytes)
	})

	it('refuses a number JavaScript cannot hold exactly', () => {
		expect(() =>
			unmarshallValue({
				N: '12345678901234567890',
			}),
		).toThrow('beyond Number.MAX_SAFE_INTEGER')
		expect(() =>
			unmarshallValue({
				N: 'abc',
			}),
		).toThrow('not a finite number')
	})

	it('refuses a decimal a JavaScript number cannot hold exactly', () => {
		expect(() =>
			unmarshallValue({
				N: '0.12345678901234567890123',
			}),
		).toThrow(
			'DynamoDB number "0.12345678901234567890123" has more digits than a JavaScript number holds',
		)
		expect(() =>
			unmarshallValue({
				N: '1234567890.1234567891',
			}),
		).toThrow('has more digits than a JavaScript number holds')
	})

	it.each([
		'0.1',
		'123.456',
		'-0.000123',
		'1.5E+3',
		'0.30000000000000004',
		'100',
		'9007199254740991',
	])('keeps %s exactly', (value) => {
		expect(
			unmarshallValue({
				N: value,
			}),
		).toBe(Number(value))
	})

	it('refuses an unknown attribute type', () => {
		expect(() =>
			unmarshallValue({
				X: '1',
			} as unknown as AttributeValue),
		).toThrow('Unknown DynamoDB attribute type: X')
		expect(() => unmarshallValue({} as AttributeValue)).toThrow('(none)')
	})

	it('unmarshall decodes every attribute of an item', () => {
		expect(unmarshall(IMAGE)).toEqual({
			name: 'Ada',
			order_id: 'o-1',
		})
	})
})

describe('toTableRecord', () => {
	it('INSERT → created with the new image, still encoded, and the decoder', () => {
		const decoded = toTableRecord(
			record('INSERT', {
				NewImage: IMAGE,
			}),
		)
		expect(decoded).toEqual({
			after: IMAGE,
			at: new Date(1761900000 * 1000),
			decode: expect.any(Function),
			expired: false,
			key: {
				order_id: {
					S: 'o-1',
				},
			},
			sequence: '100000000000000000001',
			type: 'created',
		})
		expect(
			decoded.decode({
				N: '42',
			}),
		).toBe(42)
	})

	it('MODIFY → updated with both images', () => {
		const decoded = toTableRecord(
			record('MODIFY', {
				NewImage: {
					...IMAGE,
					name: {
						S: 'Grace',
					},
				},
				OldImage: IMAGE,
			}),
		)
		expect(decoded.type).toBe('updated')
		expect(decoded.before).toEqual(IMAGE)
		expect(decoded.after).toEqual({
			...IMAGE,
			name: {
				S: 'Grace',
			},
		})
	})

	it('REMOVE by the app → deleted, not expired', () => {
		const decoded = toTableRecord(
			record('REMOVE', {
				OldImage: IMAGE,
			}),
		)
		expect(decoded.type).toBe('deleted')
		expect(decoded.expired).toBe(false)
		expect(decoded.after).toBeUndefined()
	})

	it('REMOVE by TTL → deleted and expired', () => {
		const decoded = toTableRecord(
			record(
				'REMOVE',
				{
					OldImage: IMAGE,
				},
				{
					userIdentity: {
						principalId: 'dynamodb.amazonaws.com',
						type: 'Service',
					},
				},
			),
		)
		expect(decoded.expired).toBe(true)
	})

	it.each([
		{
			principalId: 'someone.amazonaws.com',
			type: 'Service',
		},
		{
			principalId: 'dynamodb.amazonaws.com',
			type: 'User',
		},
	])('a REMOVE by another identity (%j) is not expired', (userIdentity) => {
		expect(
			toTableRecord(
				record(
					'REMOVE',
					{
						OldImage: IMAGE,
					},
					{
						userIdentity,
					},
				),
			).expired,
		).toBe(false)
	})

	it('fails a record without eventName, SequenceNumber or creation time', () => {
		expect(() =>
			toTableRecord({
				...record('INSERT', {}),
				eventName: undefined,
			}),
		).toThrow('Unknown DynamoDB stream eventName "undefined"')
		expect(() =>
			toTableRecord({
				dynamodb: {
					ApproximateCreationDateTime: 1,
				},
				eventName: 'INSERT',
				eventSource: 'aws:dynamodb',
			}),
		).toThrow('without SequenceNumber')
		expect(() =>
			toTableRecord({
				dynamodb: {
					SequenceNumber: '1',
				},
				eventName: 'INSERT',
				eventSource: 'aws:dynamodb',
			}),
		).toThrow('without ApproximateCreationDateTime')
		expect(() =>
			toTableRecord({
				eventName: 'INSERT',
				eventSource: 'aws:dynamodb',
			}),
		).toThrow('without SequenceNumber')
	})

	it('reads a record without Keys as an empty key', () => {
		const raw = record('INSERT', {
			NewImage: IMAGE,
		})
		delete raw.dynamodb?.Keys
		expect(toTableRecord(raw).key).toEqual({})
	})

	it('a record without images has neither before nor after', () => {
		const decoded = toTableRecord(record('REMOVE', {}))
		expect(decoded.before).toBeUndefined()
		expect(decoded.after).toBeUndefined()
	})
})

describe('AwsServerlessAdapter — DynamoDB stream', () => {
	const adapter = new AwsServerlessAdapter()

	it('parses a stream batch as dynamodb-stream, ordered, ids = SequenceNumber', () => {
		const parsed = adapter.parseEvent({
			Records: [
				record('INSERT', {
					NewImage: IMAGE,
				}),
			],
		})
		expect(parsed?.source).toBe('dynamodb-stream')
		expect(parsed?.ordered).toBe(true)
		expect(parsed?.records[0].recordId).toBe('100000000000000000001')
		expect(parsed?.records[0].error).toBeUndefined()
	})

	it('marks a malformed record as failed, keeping the raw record', () => {
		const raw = {
			...record('INSERT', {
				NewImage: IMAGE,
			}),
			eventName: 'TRUNCATE',
		} as unknown as DynamoDBStreamRecord
		const parsed = adapter.parseEvent({
			Records: [
				raw,
			],
		})
		expect(parsed?.records[0]).toEqual({
			body: raw,
			error: 'Unknown DynamoDB stream eventName "TRUNCATE"',
			recordId: '100000000000000000001',
		})
	})

	it('leaves the images encoded: an undeclared huge number does not fail the record', () => {
		const parsed = adapter.parseEvent({
			Records: [
				record('INSERT', {
					NewImage: {
						...IMAGE,
						big: {
							N: '99999999999999999999',
						},
					},
				}),
			],
		})
		expect(parsed?.records[0].error).toBeUndefined()
	})

	it('answers failures with batchItemFailures', () => {
		expect(
			adapter.formatResponse('dynamodb-stream', [
				'100000000000000000002',
			]),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: '100000000000000000002',
				},
			],
		})
		expect(adapter.formatResponse('dynamodb-stream', [])).toBeUndefined()
	})
})
