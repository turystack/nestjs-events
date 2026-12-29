import { Module } from '@nestjs/common'
import { currentTest, runInTest } from '@turystack/nestjs-context'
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

import { decodePayload, encodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import { eventFor } from '@/testing/testing.invoker.js'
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

const OrderCreated = defineEvent(
	'order.created',
	z.object({
		order_id: z.string(),
	}),
)

const DATA = {
	order_id: 'ord_1',
}

/** The detail a publish puts on the wire. */
async function published(publish: (service: PublisherService) => void) {
	const outgoing: Parameters<
		ConstructorParameters<typeof PublisherService>[0]['publish']
	>[0][] = []
	const service = new PublisherService({
		publish: async (input) => {
			outgoing.push(input)
		},
	})

	await service.onModuleInit()
	publish(service)
	await service.flush()

	const [input] = outgoing

	return JSON.parse(encodePayload(input.data, input))
}

/** Boots a lambda around one handler; what test each record ran inside. */
function lambda(
	options:
		| {
				schedule: true
		  }
		| {
				table: object
		  }
		| undefined = undefined,
) {
	const seen: unknown[] = []

	const declare = Handler as (source: string, options: object) => ClassDecorator

	class ProbeHandler {
		async execute() {
			await Promise.resolve()
			seen.push(currentTest())
		}
	}

	if (options && 'schedule' in options) {
		declare('schedule', {
			schema: z.object({
				scope: z.unknown(),
			}),
			trigger: {
				schedule: 'rate(1 hour)',
			},
		})(ProbeHandler)
	} else if (options) {
		declare('dynamodb-stream', {
			table: options.table,
		})(ProbeHandler)
	} else {
		declare('eventbridge-sqs', {
			event: OrderCreated,
		})(ProbeHandler)
	}

	class AppModule {}
	Module({
		imports: [
			WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
			}),
		],
		providers: [
			ProbeHandler,
		],
	})(AppModule)

	return {
		handler: Serverless.create(AppModule),
		seen,
	}
}

const queued = (...details: unknown[]) => ({
	Records: details.map((detail, index) => ({
		body: JSON.stringify({
			detail,
			'detail-type': 'order.created',
			id: `eb-${index}`,
			source: 'orders-api',
		}),
		eventSource: 'aws:sqs',
		messageId: `msg-${index}`,
	})),
})

describe('the mark of a test, from the publisher to the handler', () => {
	it('runs what a test published inside its run, and nothing else of the batch', async () => {
		const marked = await published((service) =>
			runInTest(
				{
					runId: 'run-1',
				},
				() => service.publish(OrderCreated, DATA),
			),
		)
		const real = await published((service) =>
			service.publish(OrderCreated, DATA),
		)
		const { handler, seen } = lambda()

		await handler(queued(marked, real, marked), {})

		expect(seen).toEqual([
			{
				runId: 'run-1',
			},
			undefined,
			{
				runId: 'run-1',
			},
		])
		expect(real.json.turystack).not.toHaveProperty('test')
	})

	it('crosses a mark that knows no run', async () => {
		const marked = await published((service) =>
			runInTest({}, () => service.publish(OrderCreated, DATA)),
		)
		const { handler, seen } = lambda()

		await handler(queued(marked), {})

		expect(seen).toEqual([
			{},
		])
	})

	it('runs a schedule a test invokes inside it, with its payload whole', async () => {
		const { handler, seen } = lambda({
			schedule: true,
		})
		const event = (run_id?: string) =>
			eventFor(
				'order.sweep',
				{
					domain: 'ord',
					handler: 'ProbeHandler',
					source: 'schedule',
				},
				{
					run_id,
					scope: {
						organization_ids: [
							'org_1',
						],
					},
				},
			)

		await handler(event('run-1'), {})
		await handler(event(), {})
		await handler(
			{
				detail: {
					scope: {},
				},
				'detail-type': 'Scheduled Event',
				id: 'real',
				source: 'aws.scheduler',
			},
			{},
		)

		expect(seen).toEqual([
			{
				runId: 'run-1',
			},
			{},
			undefined,
		])
	})

	it('runs the change of a test item inside a test, removed ones included', async () => {
		const image = (isTest?: boolean) => ({
			order_id: {
				S: 'ord_1',
			},
			...(isTest !== undefined && {
				is_test: {
					BOOL: isTest,
				},
			}),
		})
		const record = (images: object, eventName: string, sequence: string) => ({
			dynamodb: {
				ApproximateCreationDateTime: 1761900000,
				Keys: {
					order_id: {
						S: 'ord_1',
					},
				},
				SequenceNumber: sequence,
				...images,
			},
			eventName,
			eventSource: 'aws:dynamodb',
		})
		const { handler, seen } = lambda({
			table: {
				attributes: {
					order_id: {
						__optional: false,
						__type: 'string',
					},
				},
				key: {
					partition: 'order_id',
				},
				name: 'order',
			},
		})

		await handler(
			{
				Records: [
					record(
						{
							NewImage: image(true),
						},
						'INSERT',
						'1',
					),
					record(
						{
							NewImage: image(false),
						},
						'INSERT',
						'2',
					),
					record(
						{
							OldImage: image(true),
						},
						'REMOVE',
						'3',
					),
					record(
						{
							NewImage: image(),
						},
						'INSERT',
						'4',
					),
				],
			},
			{},
		)

		expect(seen).toEqual([
			{},
			undefined,
			{},
			undefined,
		])
	})
})

describe('the mark on the envelope', () => {
	it.each([
		null,
		true,
		'run-1',
	])('reads %j as no mark', (test) => {
		expect(
			decodePayload({
				data: {},
				turystack: {
					test,
					version: 2,
				},
			}),
		).not.toHaveProperty('test')
	})

	it('keeps the mark and drops a run that is no text', () => {
		expect(
			decodePayload({
				data: {},
				turystack: {
					test: {
						run_id: 7,
					},
					version: 2,
				},
			}).test,
		).toEqual({})
	})
})
