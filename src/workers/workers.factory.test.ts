import { Module } from '@nestjs/common'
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

/** An SQS body as the bus rule delivers it: the EventBridge envelope. */
function eb(detail: unknown) {
	return JSON.stringify({
		detail,
		'detail-type': 'order.created',
		id: 'eb-1',
		source: 'orders-api',
	})
}

/** Any payload: these tests exercise the factory, not validation. */
const AnyEvent = {
	name: 'any',
	schema: z.unknown(),
}

describe('Serverless.create', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	afterEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	it('should throw if no handlers registered', async () => {
		@Module({
			imports: [
				WorkersModule.register({
					adapter: 'aws',
					project: 'platform',
				}),
			],
		})
		class EmptyModule {}

		const lambdaHandler = Serverless.create(EmptyModule)

		await expect(lambdaHandler({}, {})).rejects.toThrow(
			'Expected exactly 1 @Handler(), found 0',
		)
	})

	it('should throw if multiple handlers registered', async () => {
		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class HandlerA {
			async execute() {}
		}

		@Handler('schedule', undefined, HOURLY)
		class HandlerB {
			async execute() {}
		}

		@Module({
			imports: [
				WorkersModule.register({
					adapter: 'aws',
					project: 'platform',
				}),
			],
			providers: [
				HandlerA,
				HandlerB,
			],
		})
		class MultiModule {}

		const lambdaHandler = Serverless.create(MultiModule)

		await expect(lambdaHandler({}, {})).rejects.toThrow(
			'Expected exactly 1 @Handler(), found 2',
		)
	})

	it('should create a working lambda handler for SQS events', async () => {
		const handleSpy = vi.fn()

		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class OrderHandler {
			async execute(event: unknown) {
				handleSpy(event)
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
				OrderHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const sqsEvent = {
			Records: [
				{
					body: eb({
						orderId: '123',
					}),
					eventSource: 'aws:sqs',
					messageId: 'msg-1',
				},
			],
		}

		const result = await lambdaHandler(sqsEvent, {})

		expect(handleSpy).toHaveBeenCalledWith({
			orderId: '123',
		})
		expect(result).toBeUndefined()
	})

	it('should validate payload with schema', async () => {
		const schema = z.object({
			orderId: z.string(),
		})
		const handleSpy = vi.fn()

		@Handler('eventbridge-sqs', {
			event: {
				name: 'order.created',
				schema,
			},
		})
		class OrderHandler {
			async execute(event: unknown) {
				handleSpy(event)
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
				OrderHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const sqsEvent = {
			Records: [
				{
					body: eb({
						orderId: '123',
					}),
					eventSource: 'aws:sqs',
					messageId: 'msg-1',
				},
			],
		}

		await lambdaHandler(sqsEvent, {})

		expect(handleSpy).toHaveBeenCalledWith({
			orderId: '123',
		})
	})

	it('should report partial batch failures for SQS', async () => {
		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class FailingHandler {
			async execute() {
				throw new Error('Processing failed')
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
				FailingHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const sqsEvent = {
			Records: [
				{
					body: eb({
						id: '1',
					}),
					eventSource: 'aws:sqs',
					messageId: 'msg-1',
				},
				{
					body: eb({
						id: '2',
					}),
					eventSource: 'aws:sqs',
					messageId: 'msg-2',
				},
			],
		}

		const result = await lambdaHandler(sqsEvent, {})

		expect(result).toEqual({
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

	it('should warn and return undefined for unparseable events', async () => {
		const handleSpy = vi.fn()

		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class TestHandler {
			async execute(event: unknown) {
				handleSpy(event)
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
				TestHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const result = await lambdaHandler(
			{
				unknown: true,
			},
			{},
		)

		expect(handleSpy).not.toHaveBeenCalled()
		expect(result).toBeUndefined()
	})

	it('should handle EventBridge events', async () => {
		const handleSpy = vi.fn()

		@Handler('eventbridge', {
			event: {
				name: 'OrderCreated',
				schema: z.object({
					orderId: z.string(),
				}),
			},
		})
		class EventHandler {
			async execute(event: unknown) {
				handleSpy(event)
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
				EventHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const ebEvent = {
			detail: {
				orderId: '789',
			},
			'detail-type': 'OrderCreated',
			id: 'eb-1',
			source: 'com.app.orders',
		}

		await lambdaHandler(ebEvent, {})

		expect(handleSpy).toHaveBeenCalledWith({
			orderId: '789',
		})
	})

	it('should handle schema validation failures as record failures', async () => {
		const schema = z.object({
			orderId: z.string(),
		})

		@Handler('eventbridge-sqs', {
			event: {
				name: 'order.created',
				schema,
			},
		})
		class StrictHandler {
			async execute() {}
		}

		@Module({
			imports: [
				WorkersModule.register({
					adapter: 'aws',
					project: 'platform',
				}),
			],
			providers: [
				StrictHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		const sqsEvent = {
			Records: [
				{
					body: eb({
						invalid: true,
					}),
					eventSource: 'aws:sqs',
					messageId: 'msg-1',
				},
			],
		}

		const result = await lambdaHandler(sqsEvent, {})

		expect(result).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-1',
				},
			],
		})
	})
})

describe('Serverless.create publisher flush', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	it('should flush pending publishes before returning', async () => {
		// The real transport would reach AWS: the SDK's credential chain probes
		// the network before failing, so the test's duration depended on it.
		// Only the wrapper's contract is under test — it awaits flush().
		const publishSpy = vi
			.spyOn(PublisherService.prototype, 'publish')
			.mockImplementation(() => {})
		const flushSpy = vi
			.spyOn(PublisherService.prototype, 'flush')
			.mockResolvedValue()
		const delivered: unknown[] = []

		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class PublishingHandler {
			constructor(private readonly publisherService: PublisherService) {}

			async execute(event: unknown) {
				this.publisherService.publish(AnyEvent, event)
				delivered.push(event)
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
				PublishingHandler,
			],
		})
		class AppModule {}

		const lambdaHandler = Serverless.create(AppModule)

		await lambdaHandler(
			{
				Records: [
					{
						body: eb({
							orderId: '9',
						}),
						eventSource: 'aws:sqs',
						messageId: 'msg-1',
					},
				],
			},
			{},
		)

		expect(delivered).toHaveLength(1)
		expect(publishSpy).toHaveBeenCalledTimes(1)
		expect(flushSpy).toHaveBeenCalledTimes(1)
		publishSpy.mockRestore()
		flushSpy.mockRestore()
	})

	it('returns only after the work another library handed to the publisher', async () => {
		let finish = () => {}
		const work = new Promise<void>((resolve) => {
			finish = resolve
		})

		@Handler('eventbridge-sqs', {
			event: AnyEvent,
		})
		class TrackingHandler {
			constructor(private readonly publisherService: PublisherService) {}

			async execute() {
				this.publisherService.track(work)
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
				TrackingHandler,
			],
		})
		class AppModule {}

		const flushSpy = vi.spyOn(PublisherService.prototype, 'flush')
		const returned = vi.fn()
		const invocation = Serverless.create(AppModule)(
			{
				Records: [
					{
						body: eb({
							orderId: '9',
						}),
						eventSource: 'aws:sqs',
						messageId: 'msg-1',
					},
				],
			},
			{},
		).then(returned)

		await vi.waitFor(() => expect(flushSpy).toHaveBeenCalled())
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(returned).not.toHaveBeenCalled()

		finish()
		await invocation
		expect(returned).toHaveBeenCalledOnce()
		flushSpy.mockRestore()
	})
})
