import { Injectable, Module } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { decodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import { AwsAdapter } from '@/publisher/aws/index.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherModule } from '@/publisher/publisher.module.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import type { PublisherModuleOptions } from '@/publisher/publisher.types.js'

/**
 * The SDK is replaced, never reached: the client records how it was built,
 * `send` records every command, and `PutEventsCommand` keeps its input.
 */
const sdk = vi.hoisted(() => {
	const send = vi.fn(async () => ({
		Entries: [
			{
				EventId: 'e-1',
			},
		],
		FailedEntryCount: 0,
	}))
	return {
		clientOptions: [] as unknown[],
		send,
	}
})

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = sdk.send
		constructor(options: unknown) {
			sdk.clientOptions.push(options)
		}
	},
	PutEventsCommand: class {
		constructor(readonly input: unknown) {}
	},
}))

const OrderCreated = defineEvent(
	'order.created',
	z.object({
		orderId: z.string(),
	}),
)

type Entry = {
	Detail: string
	DetailType: string
	EventBusName: string
	Source: string
}

async function boot(options: PublisherModuleOptions) {
	return Test.createTestingModule({
		imports: [
			PublisherModule.register(options),
		],
	}).compile()
}

/** Publishes once through the real service and adapter, returns the entry sent. */
async function sentEntry(options: PublisherModuleOptions): Promise<Entry> {
	const moduleRef = await boot(options)
	const publisher = moduleRef.get(PublisherService)
	publisher.publish(OrderCreated, {
		orderId: '1',
	})
	await publisher.flush()
	const [command] = sdk.send.mock.calls.at(-1) as unknown as [
		{
			input: {
				Entries: Entry[]
			}
		},
	]
	return command.input.Entries[0]
}

let busName: string | undefined

beforeEach(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-platform-events'
	sdk.send.mockClear()
	sdk.clientOptions.length = 0
})

afterEach(() => {
	if (busName === undefined) {
		delete process.env.EVENT_BUS_NAME
	} else {
		process.env.EVENT_BUS_NAME = busName
	}
})

describe('PublisherModule', () => {
	describe('register', () => {
		it('exposes PublisherService globally with the adapter provider', () => {
			const dynamicModule = PublisherModule.register({
				adapter: 'aws',
				project: 'platform',
			})

			expect(dynamicModule.module).toBe(PublisherModule)
			expect(dynamicModule.global).toBe(true)
			expect(dynamicModule.exports).toEqual([
				PublisherService,
			])
			expect(dynamicModule.providers).toEqual([
				expect.objectContaining({
					provide: PUBLISHER_ADAPTER,
					useFactory: expect.any(Function),
				}),
				PublisherService,
			])
		})

		it('builds an AwsAdapter at boot', async () => {
			const moduleRef = await boot({
				adapter: 'aws',
				project: 'platform',
			})

			expect(moduleRef.get(PUBLISHER_ADAPTER)).toBeInstanceOf(AwsAdapter)
		})

		it('refuses to boot without EVENT_BUS_NAME', async () => {
			delete process.env.EVENT_BUS_NAME

			await expect(
				boot({
					adapter: 'aws',
					project: 'platform',
				}),
			).rejects.toThrow(
				'[events] EVENT_BUS_NAME is not set — a running app always publishes to a bus. Locally: run `pnpm docker:up` and `pnpm infra:local`, with EVENT_BUS_NAME=local-platform-bus and AWS_ENDPOINT_URL (the emulator) in the root .env. On a stage the workers stack provides it (lambda env, SSM /<stage>/platform/EVENT_BUS_NAME)',
			)
			expect(sdk.clientOptions).toEqual([])
		})

		it('has no in-memory transport: a running app that asks for one does not boot', async () => {
			delete process.env.EVENT_BUS_NAME

			await expect(
				boot({
					adapter: 'memory',
					project: 'platform',
				} as unknown as PublisherModuleOptions),
			).rejects.toThrow(
				"[events] adapter 'memory' does not exist: a running app publishes to a bus — locally the emulator's (run `pnpm docker:up` and `pnpm infra:local`), on a stage AWS's. A test uses PublisherTestingModule from @turystack/nestjs-events/testing",
			)
			expect(sdk.clientOptions).toEqual([])
		})

		it('needs no adapter: the bus is the only transport', async () => {
			const moduleRef = await boot({
				project: 'platform',
			})

			expect(moduleRef.get(PUBLISHER_ADAPTER)).toBeInstanceOf(AwsAdapter)
		})

		it('refuses an empty EVENT_BUS_NAME too', async () => {
			process.env.EVENT_BUS_NAME = ''

			await expect(
				boot({
					adapter: 'aws',
					project: 'platform',
				}),
			).rejects.toThrow('[events] EVENT_BUS_NAME is not set')
		})

		it('reads the bus name at boot, not at register time', async () => {
			const dynamicModule = PublisherModule.register({
				adapter: 'aws',
				project: 'platform',
			})
			process.env.EVENT_BUS_NAME = 'later-bus'

			const moduleRef = await Test.createTestingModule({
				imports: [
					dynamicModule,
				],
			}).compile()
			const publisher = moduleRef.get(PublisherService)
			publisher.publish(OrderCreated, {
				orderId: '1',
			})
			await publisher.flush()

			const [command] = sdk.send.mock.calls[0] as unknown as [
				{
					input: {
						Entries: Entry[]
					}
				},
			]
			expect(command.input.Entries[0].EventBusName).toBe('later-bus')
		})

		it('builds the client with the configured region and credentials, or none', async () => {
			const credentials = {
				accessKeyId: 'key',
				secretAccessKey: 'secret',
			}

			await boot({
				adapter: 'aws',
				aws: {
					credentials,
					region: 'sa-east-1',
				},
				project: 'platform',
			})
			await boot({
				adapter: 'aws',
				project: 'platform',
			})

			expect(sdk.clientOptions).toEqual([
				{
					credentials,
					region: 'sa-east-1',
				},
				{
					credentials: undefined,
					region: undefined,
				},
			])
		})

		it('defaults the source to the project', async () => {
			const entry = await sentEntry({
				adapter: 'aws',
				project: 'platform',
			})

			expect(entry.Source).toBe('platform')
			expect(entry.EventBusName).toBe('dev-platform-events')
			expect(entry.DetailType).toBe('order.created')
		})

		it('honors an explicit source', async () => {
			const entry = await sentEntry({
				adapter: 'aws',
				project: 'platform',
				source: 'orders-api',
			})

			expect(entry.Source).toBe('orders-api')
		})

		it('sends the payload in the shared wire format', async () => {
			const entry = await sentEntry({
				adapter: 'aws',
				project: 'platform',
			})

			expect(decodePayload(JSON.parse(entry.Detail))).toEqual({
				body: {
					orderId: '1',
				},
				publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
			})
		})
	})

	describe('integration', () => {
		@Injectable()
		class DomainService {
			constructor(readonly publisherService: PublisherService) {}
		}

		@Module({
			providers: [
				DomainService,
			],
		})
		class DomainLibModule {}

		it('shares the app-wide PublisherService with domain libs', async () => {
			const moduleRef = await Test.createTestingModule({
				imports: [
					PublisherModule.register({
						adapter: 'aws',
						project: 'platform',
					}),
					DomainLibModule,
				],
			}).compile()

			const domainService = moduleRef.get(DomainService)
			expect(domainService.publisherService).toBeInstanceOf(PublisherService)
			expect(domainService.publisherService).toBe(
				moduleRef.get(PublisherService),
			)
		})
	})
})
