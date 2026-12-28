import type { ConsoleLogger } from '@nestjs/common'
import { Module } from '@nestjs/common'
import { LoggerService } from '@turystack/nestjs-logger'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import { PublisherService } from '@/publisher/publisher.service.js'
import { AwsServerlessAdapter } from '@/workers/aws/index.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'
import { ServerlessService } from '@/workers/workers.service.js'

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

// WorkersModule boots the publisher, which needs the bus name the stack injects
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

/** Deploy-only triggers the s3 and schedule sources require. */
const HOURLY = {
	trigger: {
		schedule: 'rate(1 hour)',
	},
} as const
const UPLOADS = {
	trigger: {
		path: 'uploads/',
	},
}

function lambdaFor(
	handler: new (...args: never[]) => unknown,
	publisher = false,
) {
	@Module({
		imports: [
			WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
			}),
			...(publisher ? [] : []),
		],
		providers: [
			handler,
		],
	})
	class AppModule {}

	return Serverless.create(AppModule)
}

const ebEvent = {
	detail: {
		orderId: '1',
	},
	'detail-type': 'order.created',
	id: 'eb-1',
	source: 'orders-api',
}

/** An SQS record holding the EventBridge envelope S3 publishes. */
function s3Record(key: string, messageId: string) {
	return {
		body: JSON.stringify({
			detail: {
				bucket: {
					name: 'dev-acme-files-a1b2c3',
				},
				object: {
					etag: 'etag',
					key,
					size: 1,
				},
			},
			'detail-type': 'Object Created',
			id: messageId,
			source: 'aws.s3',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

/** An SQS record holding a bus event. */
function queuedRecord(detail: unknown, messageId: string) {
	return {
		body: JSON.stringify({
			detail,
			'detail-type': 'order.created',
			id: messageId,
			source: 'orders-api',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

const OrderCreated = {
	name: 'order.created',
	schema: z.object({
		orderId: z.string(),
	}),
}

describe('Serverless.create record failures', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	afterEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
		vi.restoreAllMocks()
	})

	it('rejects the invocation when an eventbridge record fails, so Lambda retries', async () => {
		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class FailingEventHandler {
			async execute() {
				throw new Error('downstream down')
			}
		}

		await expect(lambdaFor(FailingEventHandler)(ebEvent, {})).rejects.toThrow(
			'1 of 1 record(s) failed in FailingEventHandler',
		)
	})

	it('resolves when the eventbridge record succeeds', async () => {
		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class FineEventHandler {
			async execute() {}
		}

		await expect(
			lambdaFor(FineEventHandler)(ebEvent, {}),
		).resolves.toBeUndefined()
	})

	it('rejects when a schedule record fails', async () => {
		@Handler('schedule', undefined, HOURLY)
		class FailingNightly {
			async execute() {
				throw new Error('nightly failed')
			}
		}

		await expect(
			lambdaFor(FailingNightly)(
				{
					detail: {},
					'detail-type': 'Scheduled Event',
					id: 'run-1',
					source: 'aws.scheduler',
				},
				{},
			),
		).rejects.toThrow('1 of 1 record(s) failed in FailingNightly')
	})

	it('resolves with batchItemFailures for a failing S3 record', async () => {
		@Handler(
			's3',
			{},
			{
				trigger: {
					path: 'uploads/',
				},
			},
		)
		class FailingUpload {
			async execute(event: { key: string }) {
				if (event.key === 'uploads/bad.csv') {
					throw new Error('unreadable')
				}
			}
		}

		await expect(
			lambdaFor(FailingUpload)(
				{
					Records: [
						s3Record('uploads/good.csv', 'msg-1'),
						s3Record('uploads/bad.csv', 'msg-2'),
					],
				},
				{},
			),
		).resolves.toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-2',
				},
			],
		})
	})

	it('logs the failed record with snake_case keys: record_id, never recordId', async () => {
		// The console echo of the logger's own `@nestjs/common` copy: the parent
		// of `LoggerService`, which prints the line after it is renamed.
		const echoed = vi
			.spyOn(
				Object.getPrototypeOf(LoggerService.prototype) as ConsoleLogger,
				'error',
			)
			.mockImplementation(() => undefined)

		@Handler('s3', {}, UPLOADS)
		class FailingUpload {
			async execute() {
				throw new Error('unreadable')
			}
		}

		await lambdaFor(FailingUpload)(
			{
				Records: [
					s3Record('uploads/bad.csv', 'msg-9'),
				],
			},
			{},
		)

		const line = echoed.mock.calls.find(
			([message]) => message === 'Record processing failed',
		)?.[1] as Record<string, unknown> | undefined

		expect(line).toMatchObject({
			handler: 'FailingUpload',
			record_id: 'msg-9',
		})
		expect(line).not.toHaveProperty('recordId')
	})

	it('logs the failed record with the event it carried: its body, name and delivery', async () => {
		const echoed = vi
			.spyOn(
				Object.getPrototypeOf(LoggerService.prototype) as ConsoleLogger,
				'error',
			)
			.mockImplementation(() => undefined)

		@Handler('eventbridge-sqs', {
			event: {
				name: 'order.created',
				schema: z.object({
					id: z.string(),
				}),
			},
		})
		class FailingQueueHandler {
			async execute() {
				throw new Error('bad record')
			}
		}

		await lambdaFor(FailingQueueHandler)(
			{
				Records: [
					queuedRecord(
						{
							id: '7',
						},
						'msg-7',
					),
				],
			},
			{},
		)

		const line = echoed.mock.calls.find(
			([message]) => message === 'Record processing failed',
		)?.[1] as Record<string, unknown> | undefined

		expect(line).toMatchObject({
			body: {
				id: '7',
			},
			delivery_id: 'msg-7',
			event: 'order.created',
			handler: 'FailingQueueHandler',
			record_id: 'msg-7',
		})
	})

	it('resolves with batchItemFailures for eventbridge-sqs instead of throwing', async () => {
		@Handler('eventbridge-sqs', {
			event: {
				name: 'order.created',
				schema: z.object({
					id: z.string(),
				}),
			},
		})
		class FailingQueueHandler {
			async execute(event: { id: string }) {
				if (event.id === '2') {
					throw new Error('bad record')
				}
			}
		}

		await expect(
			lambdaFor(FailingQueueHandler)(
				{
					Records: [
						queuedRecord(
							{
								id: '1',
							},
							'msg-1',
						),
						queuedRecord(
							{
								id: '2',
							},
							'msg-2',
						),
						// not an envelope: passed raw, the schema rejects it → DLQ
						{
							body: 'garbage',
							eventSource: 'aws:sqs',
							messageId: 'msg-3',
						},
					],
				},
				{},
			),
		).resolves.toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-2',
				},
				{
					itemIdentifier: 'msg-3',
				},
			],
		})
	})

	it('never calls the handler for a body that is not an envelope, even without a schema', async () => {
		const execute = vi.fn(async () => {})

		@Handler(
			's3',
			{},
			{
				trigger: {
					path: 'uploads/',
				},
			},
		)
		class Unvalidated {
			execute = execute
		}

		await expect(
			lambdaFor(Unvalidated)(
				{
					Records: [
						{
							body: '{"key":"uploads/a.csv"}',
							eventSource: 'aws:sqs',
							messageId: 'msg-1',
						},
						s3Record('uploads/b.csv', 'msg-2'),
					],
				},
				{},
			),
		).resolves.toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-1',
				},
			],
		})
		expect(execute).toHaveBeenCalledTimes(1)
		expect(execute).toHaveBeenCalledWith(
			expect.objectContaining({
				key: 'uploads/b.csv',
			}),
			{},
		)
	})

	it('rejects a raw body even when its JSON would satisfy the schema', async () => {
		const execute = vi.fn(async (_event: { id: string }) => {})

		@Handler('eventbridge-sqs', {
			event: {
				name: 'order.created',
				schema: z.object({
					id: z.string(),
				}),
			},
		})
		class Strict {
			execute = execute
		}

		await expect(
			lambdaFor(Strict)(
				{
					Records: [
						{
							body: '{"id":"1"}',
							eventSource: 'aws:sqs',
							messageId: 'msg-1',
						},
					],
				},
				{},
			),
		).resolves.toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-1',
				},
			],
		})
		expect(execute).not.toHaveBeenCalled()
	})

	it('runs without a publisher when the module provides parsing alone', async () => {
		const execute = vi.fn(async () => {})

		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class Plain {
			execute = execute
		}

		@Module({
			providers: [
				{
					provide: SERVERLESS_ADAPTER,
					useValue: new AwsServerlessAdapter(),
				},
				ServerlessService,
				Plain,
			],
		})
		class ParsingOnly {}

		await expect(
			Serverless.create(ParsingOnly)(ebEvent, {}),
		).resolves.toBeUndefined()
		expect(execute).toHaveBeenCalledTimes(1)
	})

	it('ignores an SNS event, which no source accepts any more', async () => {
		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class Never {
			async execute() {
				throw new Error('must not run')
			}
		}

		await expect(
			lambdaFor(Never)(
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
				{},
			),
		).resolves.toBeUndefined()
	})

	it('flushes the publisher before throwing', async () => {
		const order: string[] = []
		vi.spyOn(PublisherService.prototype, 'flush').mockImplementation(
			async () => {
				order.push('flush')
			},
		)

		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class PublishThenFail {
			async execute() {
				order.push('execute')
				throw new Error('after publishing')
			}
		}

		await expect(
			lambdaFor(PublishThenFail, true)(ebEvent, {}).catch((error: Error) => {
				order.push('rejected')
				throw error
			}),
		).rejects.toThrow('1 of 1 record(s) failed in PublishThenFail')
		expect(order).toEqual([
			'execute',
			'flush',
			'rejected',
		])
	})
})

describe('Serverless.create boot failures', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	it('rejects the invocation instead of exiting the process, and boots again next time', async () => {
		const exit = vi.spyOn(process, 'exit').mockImplementation((() => {
			throw new Error('process.exit was called')
		}) as never)
		const execute = vi.fn()

		@Handler('eventbridge', {
			event: {
				name: 'order.created',
				schema: z.object({
					orderId: z.string(),
				}),
			},
		})
		class BootHandler {
			async execute(event: unknown) {
				execute(event)
			}
		}

		const handler = lambdaFor(BootHandler)
		const saved = process.env.EVENT_BUS_NAME
		delete process.env.EVENT_BUS_NAME

		try {
			await expect(handler(ebEvent, {})).rejects.toThrow(
				'[events] EVENT_BUS_NAME is not set',
			)
			expect(exit).not.toHaveBeenCalled()
			expect(execute).not.toHaveBeenCalled()

			// the failed boot is not cached: once the variable exists, the next
			// invocation boots and runs
			process.env.EVENT_BUS_NAME = saved
			await handler(ebEvent, {})
			expect(execute).toHaveBeenCalledTimes(1)
		} finally {
			process.env.EVENT_BUS_NAME = saved
			exit.mockRestore()
		}
	})
})
