import { randomUUID } from 'node:crypto'

import { Module } from '@nestjs/common'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { TableChange } from '@/workers/stream/stream.types.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'

/**
 * A real DynamoDB Local: the test writes to a table with a stream, reads the
 * shard through the Streams API and feeds the records to the runtime — the
 * path a Lambda event source mapping takes, without Lambda.
 *
 * Spoken over the JSON wire protocol with `fetch`: neither
 * `@aws-sdk/client-dynamodb` nor `@aws-sdk/client-dynamodb-streams` is a
 * dependency of this package. DynamoDB Local does not check signatures, only
 * reads the access key and region off the Authorization header.
 */
const ENDPOINT = process.env.TEST_DYNAMODB_ENDPOINT ?? 'http://localhost:8100'
const TABLE = `e2e-stream-${randomUUID().slice(0, 8)}`

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = vi.fn(async () => ({
			Entries: [],
			FailedEntryCount: 0,
		}))
	},
	PutEventsCommand: class {},
}))

async function call<T>(target: string, body: object): Promise<T> {
	const response = await fetch(ENDPOINT, {
		body: JSON.stringify(body),
		headers: {
			authorization:
				'AWS4-HMAC-SHA256 Credential=local/20261031/us-east-1/dynamodb/aws4_request, SignedHeaders=host, Signature=0',
			'content-type': 'application/x-amz-json-1.0',
			'x-amz-date': '20261031T000000Z',
			'x-amz-target': target,
		},
		method: 'POST',
	})
	const json = (await response.json()) as T
	if (!response.ok) {
		throw new Error(`${target} failed: ${JSON.stringify(json)}`)
	}
	return json
}

const dynamo = <T>(operation: string, body: object) =>
	call<T>(`DynamoDB_20120810.${operation}`, body)
const streams = <T>(operation: string, body: object) =>
	call<T>(`DynamoDBStreams_20120810.${operation}`, body)

/** Every record of the table's stream, shard by shard, from the start. */
async function readStream(streamArn: string): Promise<unknown[]> {
	const { StreamDescription } = await streams<{
		StreamDescription: {
			Shards: {
				ShardId: string
			}[]
		}
	}>('DescribeStream', {
		StreamArn: streamArn,
	})
	const records: unknown[] = []
	for (const shard of StreamDescription.Shards) {
		let { ShardIterator } = await streams<{
			ShardIterator?: string
		}>('GetShardIterator', {
			ShardId: shard.ShardId,
			ShardIteratorType: 'TRIM_HORIZON',
			StreamArn: streamArn,
		})
		while (ShardIterator) {
			const page = await streams<{
				NextShardIterator?: string
				Records: unknown[]
			}>('GetRecords', {
				ShardIterator,
			})
			records.push(...page.Records)
			// an open shard always returns a next iterator: stop when it is drained
			ShardIterator =
				page.Records.length > 0 ? page.NextShardIterator : undefined
		}
	}
	return records
}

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

let streamArn: string
const started = Date.now()

beforeAll(async () => {
	process.env.EVENT_BUS_NAME ??= 'dev-acme-bus'
	const created = await dynamo<{
		TableDescription: {
			LatestStreamArn: string
		}
	}>('CreateTable', {
		AttributeDefinitions: [
			{
				AttributeName: 'order_id',
				AttributeType: 'S',
			},
		],
		BillingMode: 'PAY_PER_REQUEST',
		KeySchema: [
			{
				AttributeName: 'order_id',
				KeyType: 'HASH',
			},
		],
		StreamSpecification: {
			StreamEnabled: true,
			StreamViewType: 'NEW_AND_OLD_IMAGES',
		},
		TableName: TABLE,
	})
	streamArn = created.TableDescription.LatestStreamArn
})

afterAll(async () => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
	await dynamo('DeleteTable', {
		TableName: TABLE,
	}).catch(() => undefined)
})

describe('dynamodb-stream against DynamoDB Local', () => {
	it('turns real stream records into TableChanges, dropping metadata-only updates and failing only the invalid item', async () => {
		const key = {
			order_id: {
				S: 'o-1',
			},
		}
		await dynamo('PutItem', {
			Item: {
				...key,
				name: {
					S: 'Ada',
				},
				total: {
					N: '10',
				},
			},
			TableName: TABLE,
		})
		await dynamo('UpdateItem', {
			ExpressionAttributeNames: {
				'#name': 'name',
			},
			ExpressionAttributeValues: {
				':name': {
					S: 'Grace',
				},
			},
			Key: key,
			TableName: TABLE,
			UpdateExpression: 'SET #name = :name',
		})
		// an attribute the table does not declare: a MODIFY the handler never sees
		await dynamo('UpdateItem', {
			ExpressionAttributeValues: {
				':at': {
					S: '2026-10-31T10:00:00Z',
				},
			},
			Key: key,
			TableName: TABLE,
			UpdateExpression: 'SET updated_at = :at',
		})
		await dynamo('DeleteItem', {
			Key: key,
			TableName: TABLE,
		})
		// does not match the declaration: total is a string
		await dynamo('PutItem', {
			Item: {
				name: {
					S: 'Bad',
				},
				order_id: {
					S: 'o-2',
				},
				total: {
					S: 'ten',
				},
			},
			TableName: TABLE,
		})

		const records = (await readStream(streamArn)) as {
			dynamodb: {
				SequenceNumber: string
			}
			eventName: string
		}[]
		expect(records.map((record) => record.eventName)).toEqual([
			'INSERT',
			'MODIFY',
			'MODIFY',
			'REMOVE',
			'INSERT',
		])

		const received: TableChange<Order>[] = []

		@Handler('dynamodb-stream', {
			table: order,
		})
		class IndexOrder {
			execute = async (change: TableChange<Order>) => {
				received.push(change)
			}
		}

		@Module({
			imports: [
				WorkersModule.register({
					adapter: 'aws',
					project: 'e2e',
				}),
			],
			providers: [
				IndexOrder,
			],
		})
		class HandlerModule {}

		// what the event source mapping hands the function: the records as read
		const response = await Serverless.create(HandlerModule)(
			{
				Records: records,
			},
			{},
		)

		const invalid = records[4].dynamodb.SequenceNumber
		expect(response).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: invalid,
				},
			],
		})

		const ada = {
			name: 'Ada',
			order_id: 'o-1',
			total: 10,
		}
		const grace = {
			...ada,
			name: 'Grace',
		}
		expect(received.map(({ at: _at, ...change }) => change)).toEqual([
			{
				after: ada,
				key: {
					order_id: 'o-1',
				},
				sequence: records[0].dynamodb.SequenceNumber,
				type: 'created',
			},
			{
				after: grace,
				before: ada,
				changed: [
					'name',
				],
				key: {
					order_id: 'o-1',
				},
				sequence: records[1].dynamodb.SequenceNumber,
				type: 'updated',
			},
			{
				before: grace,
				key: {
					order_id: 'o-1',
				},
				reason: 'removed',
				sequence: records[3].dynamodb.SequenceNumber,
				type: 'deleted',
			},
		])
		// ApproximateCreationDateTime is epoch seconds: the write happened now
		for (const change of received) {
			expect(change.at).toBeInstanceOf(Date)
			expect(Math.abs(change.at.getTime() - started)).toBeLessThan(120_000)
		}
	})
})
