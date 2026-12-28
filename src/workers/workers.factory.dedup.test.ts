import { Module } from '@nestjs/common'
import { LoggerService } from '@turystack/nestjs-logger'
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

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

beforeEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

function lambdaFor(handler: new (...args: never[]) => unknown) {
	@Module({
		imports: [
			WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
			}),
		],
		providers: [
			handler,
		],
	})
	class AppModule {}

	return Serverless.create(AppModule)
}

const OrderCreated = {
	name: 'order.created',
	schema: z.object({
		identifier: z.string(),
		orderId: z.string(),
	}),
}

/** An SQS record of the bus event, as the queue redelivers it. */
function queued(identifier: string, messageId: string, eventId = messageId) {
	return {
		body: JSON.stringify({
			detail: {
				identifier,
				orderId: '1',
			},
			'detail-type': 'order.created',
			id: eventId,
			source: 'orders-api',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

describe('Serverless.create — every delivery runs once', () => {
	it('runs a redelivered event and an outbox resend of it once, a new fact again', async () => {
		const effect = vi.fn()

		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class ReserveStockHandler {
			async execute(order: { identifier: string }) {
				effect(order.identifier)
			}
		}

		const lambda = lambdaFor(ReserveStockHandler)

		// the same message twice, then a resend through the relay (a new bus
		// event and message, the same identifier), then a new fact
		await expect(
			lambda(
				{
					Records: [
						queued('order-1#t1', 'msg-1'),
						queued('order-1#t1', 'msg-1'),
					],
				},
				{},
			),
		).resolves.toBeUndefined()
		await lambda(
			{
				Records: [
					queued('order-1#t1', 'msg-2', 'eb-resent'),
					queued('order-1#t2', 'msg-3'),
				],
			},
			{},
		)

		expect(effect.mock.calls).toEqual([
			[
				'order-1#t1',
			],
			[
				'order-1#t2',
			],
		])
	})

	it('runs a failed delivery again on its retry, reporting only that record', async () => {
		let attempts = 0

		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class FlakyHandler {
			async execute() {
				attempts += 1
				if (attempts === 1) {
					throw new Error('provider down')
				}
			}
		}

		const lambda = lambdaFor(FlakyHandler)
		const event = {
			Records: [
				queued('order-9', 'msg-9'),
			],
		}

		await expect(lambda(event, {})).resolves.toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'msg-9',
				},
			],
		})
		await expect(lambda(event, {})).resolves.toBeUndefined()
		await expect(lambda(event, {})).resolves.toBeUndefined()
		expect(attempts).toBe(2)
	})

	it('runs a schedule once per execution id, every execution of it', async () => {
		const runs = vi.fn()

		@Handler('schedule', undefined, {
			trigger: {
				schedule: 'rate(1 hour)',
			},
		})
		class ExpireSessionsHandler {
			async execute() {
				runs()
			}
		}

		const lambda = lambdaFor(ExpireSessionsHandler)
		const run = (id: string) => ({
			detail: {},
			'detail-type': 'Scheduled Event',
			id,
			source: 'aws.scheduler',
		})

		await lambda(run('exec-1'), {})
		await lambda(run('exec-1'), {})
		await lambda(run('exec-2'), {})

		expect(runs).toHaveBeenCalledTimes(2)
	})

	it('runs every delivery of a handler that turned deduplication off, with its reason', async () => {
		const effect = vi.fn()

		@Handler('eventbridge-sqs', {
			deduplication: {
				disabled: 'upserts absolute state keyed by the order',
			},
			event: OrderCreated,
		})
		class UpsertOrderHandler {
			async execute() {
				effect()
			}
		}

		const lambda = lambdaFor(UpsertOrderHandler)
		await lambda(
			{
				Records: [
					queued('order-1', 'msg-1'),
					queued('order-1', 'msg-1'),
				],
			},
			{},
		)

		expect(effect).toHaveBeenCalledTimes(2)
	})
	it('logs a skipped duplicate with its key in full', async () => {
		const info = vi.spyOn(LoggerService.prototype, 'info')

		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class NotifyHandler {
			async execute() {}
		}

		const lambda = lambdaFor(NotifyHandler)
		await lambda(
			{
				Records: [
					queued('bia@acme.com#t1', 'msg-1'),
					queued('bia@acme.com#t1', 'msg-1'),
				],
			},
			{},
		)

		const skipped = info.mock.calls.filter(
			([message]) => message === 'Duplicate delivery skipped',
		)
		info.mockRestore()

		expect(skipped).toHaveLength(1)
		expect(JSON.stringify(skipped[0]?.[1])).toContain('bia@acme.com#t1')
	})
})
