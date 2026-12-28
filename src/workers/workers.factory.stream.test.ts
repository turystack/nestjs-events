import { Module } from '@nestjs/common'
import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import type {
	AttributeValue,
	DynamoDBStreamRecord,
} from '@/workers/aws/aws.types.js'
import type { TableChange } from '@/workers/stream/stream.types.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'

/** The SDK is replaced: nothing in these tests may reach AWS. */
vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = vi.fn(async () => ({
			Entries: [],
			FailedEntryCount: 0,
		}))
	},
	PutEventsCommand: class {},
}))

let busName: string | undefined
beforeAll(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-platform-events'
})
afterAll(() => {
	if (busName === undefined) {
		delete process.env.EVENT_BUS_NAME
	} else {
		process.env.EVENT_BUS_NAME = busName
	}
})
afterEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

const string = {
	__optional: false,
	__type: 'string',
} as const

const order = {
	attributes: {
		name: string,
		order_id: string,
		total: {
			__optional: false,
			__type: 'number',
		},
	},
	key: {
		partition: 'order_id',
	},
	name: 'order',
} as const

type Order = {
	name: string
	order_id: string
	total: number
}

function image(name: string, total = 10): Record<string, AttributeValue> {
	return {
		name: {
			S: name,
		},
		order_id: {
			S: 'o-1',
		},
		total: {
			N: String(total),
		},
	}
}

let sequence = 0

/** A raw record as the event source mapping delivers it (recorded shape). */
function raw(
	eventName: 'INSERT' | 'MODIFY' | 'REMOVE',
	images: {
		NewImage?: Record<string, AttributeValue>
		OldImage?: Record<string, AttributeValue>
	},
	extra: Partial<DynamoDBStreamRecord> = {},
): DynamoDBStreamRecord {
	sequence += 1
	return {
		awsRegion: 'us-east-1',
		dynamodb: {
			ApproximateCreationDateTime: 1761900000,
			Keys: {
				order_id: {
					S: 'o-1',
				},
			},
			SequenceNumber: `${sequence}`.padStart(21, '0'),
			SizeBytes: 64,
			StreamViewType: 'NEW_AND_OLD_IMAGES',
			...images,
		},
		eventID: `event-${sequence}`,
		eventName,
		eventSource: 'aws:dynamodb',
		eventSourceARN:
			'arn:aws:dynamodb:us-east-1:123456789012:table/dev-order/stream/2026-10-31T00:00:00.000',
		eventVersion: '1.1',
		...extra,
	} as DynamoDBStreamRecord
}

/** Boots a lambda around one stream handler and records what it receives. */
function lambda(fail?: (change: TableChange<Order>) => boolean) {
	const received: TableChange<Order>[] = []

	@Handler('dynamodb-stream', {
		table: order,
	})
	class IndexOrder {
		execute = async (change: TableChange<Order>) => {
			if (fail?.(change)) {
				throw new Error('handler failed')
			}
			received.push(change)
		}
	}

	@Module({
		imports: [
			WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
			}),
		],
		providers: [
			IndexOrder,
		],
	})
	class HandlerModule {}

	return {
		handler: Serverless.create(HandlerModule),
		received,
	}
}

describe('Serverless.create — dynamodb-stream', () => {
	it('hands each write to the handler as a TableChange', async () => {
		const { handler, received } = lambda()
		const insert = raw('INSERT', {
			NewImage: image('Ada'),
		})
		const modify = raw('MODIFY', {
			NewImage: image('Grace'),
			OldImage: image('Ada'),
		})
		const remove = raw('REMOVE', {
			OldImage: image('Grace'),
		})
		const expire = raw(
			'REMOVE',
			{
				OldImage: image('Grace'),
			},
			{
				userIdentity: {
					principalId: 'dynamodb.amazonaws.com',
					type: 'Service',
				},
			},
		)

		const response = await handler(
			{
				Records: [
					insert,
					modify,
					remove,
					expire,
				],
			},
			{},
		)

		expect(response).toBeUndefined()
		const at = new Date(1761900000 * 1000)
		const ada = {
			name: 'Ada',
			order_id: 'o-1',
			total: 10,
		}
		const grace = {
			...ada,
			name: 'Grace',
		}
		expect(received).toEqual([
			{
				after: ada,
				at,
				key: {
					order_id: 'o-1',
				},
				sequence: insert.dynamodb?.SequenceNumber,
				type: 'created',
			},
			{
				after: grace,
				at,
				before: ada,
				changed: [
					'name',
				],
				key: {
					order_id: 'o-1',
				},
				sequence: modify.dynamodb?.SequenceNumber,
				type: 'updated',
			},
			{
				at,
				before: grace,
				key: {
					order_id: 'o-1',
				},
				reason: 'removed',
				sequence: remove.dynamodb?.SequenceNumber,
				type: 'deleted',
			},
			{
				at,
				before: grace,
				key: {
					order_id: 'o-1',
				},
				reason: 'expired',
				sequence: expire.dynamodb?.SequenceNumber,
				type: 'deleted',
			},
		])
	})

	it('drops a MODIFY that changed no declared field', async () => {
		const { handler, received } = lambda()
		const metadataOnly = raw('MODIFY', {
			NewImage: {
				...image('Ada'),
				updated_at: {
					S: '2026-10-31T10:00:00Z',
				},
			},
			OldImage: {
				...image('Ada'),
				updated_at: {
					S: '2026-10-31T09:00:00Z',
				},
			},
		})

		expect(
			await handler(
				{
					Records: [
						metadataOnly,
					],
				},
				{},
			),
		).toBeUndefined()
		expect(received).toEqual([])
	})

	it('fails only the invalid item, reports its SequenceNumber and stops there', async () => {
		const { handler, received } = lambda()
		const good = raw('INSERT', {
			NewImage: image('Ada'),
		})
		const invalid = raw('INSERT', {
			NewImage: {
				...image('Bad'),
				total: {
					S: 'ten',
				},
			},
		})
		const after = raw('INSERT', {
			NewImage: image('Later'),
		})

		const response = await handler(
			{
				Records: [
					good,
					invalid,
					after,
				],
			},
			{},
		)

		expect(response).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: invalid.dynamodb?.SequenceNumber,
				},
			],
		})
		// the item before it was handled; the one after is redelivered from the
		// failure, so running it now would put it ahead of the failed one
		expect(received.map((change) => change.sequence)).toEqual([
			good.dynamodb?.SequenceNumber,
		])
	})

	it('reports a record the adapter could not decode as that item', async () => {
		const { handler, received } = lambda()
		const broken = raw('INSERT', {
			NewImage: {
				...image('Ada'),
				total: {
					N: '99999999999999999999',
				},
			},
		})

		expect(
			await handler(
				{
					Records: [
						broken,
					],
				},
				{},
			),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: broken.dynamodb?.SequenceNumber,
				},
			],
		})
		expect(received).toEqual([])
	})

	it('ignores an undeclared attribute it could not decode — the record still reaches the handler', async () => {
		const { handler, received } = lambda()
		const insert = raw('INSERT', {
			NewImage: {
				...image('Ada'),
				huge: {
					N: '99999999999999999999',
				},
				odd: {
					N: '0.12345678901234567890123',
				},
			},
		})

		expect(
			await handler(
				{
					Records: [
						insert,
					],
				},
				{},
			),
		).toBeUndefined()
		expect(received.map((change) => change.type)).toEqual([
			'created',
		])
	})

	it('fails a declared number a JavaScript number cannot hold exactly', async () => {
		const { handler, received } = lambda()
		const lossy = raw('INSERT', {
			NewImage: {
				...image('Ada'),
				total: {
					N: '0.12345678901234567890123',
				},
			},
		})

		expect(
			await handler(
				{
					Records: [
						lossy,
					],
				},
				{},
			),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: lossy.dynamodb?.SequenceNumber,
				},
			],
		})
		expect(received).toEqual([])
	})

	it('reports a handler error as a failure of that record', async () => {
		const { handler, received } = lambda((change) => change.type === 'deleted')
		const insert = raw('INSERT', {
			NewImage: image('Ada'),
		})
		const remove = raw('REMOVE', {
			OldImage: image('Ada'),
		})

		expect(
			await handler(
				{
					Records: [
						insert,
						remove,
					],
				},
				{},
			),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: remove.dynamodb?.SequenceNumber,
				},
			],
		})
		expect(received).toHaveLength(1)
	})

	it('fails a stream record that reaches a handler without { table }', async () => {
		@Handler(
			'schedule',
			{
				schema: z.unknown(),
			},
			{
				trigger: {
					schedule: 'rate(1 hour)',
				},
			},
		)
		class Nightly {
			execute = vi.fn(async () => {})
		}

		@Module({
			imports: [
				WorkersModule.register({
					adapter: 'aws',
					project: 'platform',
				}),
			],
			providers: [
				Nightly,
			],
		})
		class HandlerModule {}

		const record = raw('INSERT', {
			NewImage: image('Ada'),
		})
		expect(
			await Serverless.create(HandlerModule)(
				{
					Records: [
						record,
					],
				},
				{},
			),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: record.dynamodb?.SequenceNumber,
				},
			],
		})
	})
})
