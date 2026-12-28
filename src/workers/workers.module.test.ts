import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import { AwsServerlessAdapter } from '@/workers/aws/index.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import { infraRegistry } from '@/workers/workers.decorator.js'
import { WorkersModule } from '@/workers/workers.module.js'
import { ServerlessService } from '@/workers/workers.service.js'

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = vi.fn()
	},
	PutEventsCommand: class {},
}))

const InvoiceSent = defineEvent(
	'invoice.sent',
	z.object({
		invoiceId: z.string(),
	}),
)

let busName: string | undefined

beforeEach(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-platform-events'
	infraRegistry.length = 0
})

afterEach(() => {
	if (busName === undefined) {
		delete process.env.EVENT_BUS_NAME
	} else {
		process.env.EVENT_BUS_NAME = busName
	}
	infraRegistry.length = 0
})

describe('WorkersModule', () => {
	describe('register', () => {
		it('is global and exports the parsing service and the publisher', () => {
			const dynamicModule = WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
			})

			expect(dynamicModule.module).toBe(WorkersModule)
			expect(dynamicModule.global).toBe(true)
			expect(dynamicModule.exports).toEqual([
				PublisherService,
				ServerlessService,
			])
		})

		it('boots the AWS parsing adapter and the publisher', async () => {
			const moduleRef = await Test.createTestingModule({
				imports: [
					WorkersModule.register({
						adapter: 'aws',
						project: 'platform',
					}),
				],
			}).compile()

			expect(moduleRef.get(SERVERLESS_ADAPTER)).toBeInstanceOf(
				AwsServerlessAdapter,
			)
			expect(moduleRef.get(ServerlessService)).toBeInstanceOf(ServerlessService)
			expect(moduleRef.get(PublisherService)).toBeInstanceOf(PublisherService)
		})

		it('lets a handler inject PublisherService and publish through the adapter', async () => {
			const publish = vi.fn(async () => {})

			@Injectable()
			class Consumer {
				constructor(readonly publisherService: PublisherService) {}
			}

			const moduleRef = await Test.createTestingModule({
				imports: [
					WorkersModule.register({
						adapter: 'aws',
						project: 'platform',
					}),
				],
				providers: [
					Consumer,
				],
			})
				.overrideProvider(PUBLISHER_ADAPTER)
				.useValue({
					publish,
				})
				.compile()
			await moduleRef.init()

			const { publisherService } = moduleRef.get(Consumer)
			publisherService.publish(InvoiceSent, {
				invoiceId: 'i-1',
			})
			await publisherService.flush()

			expect(publisherService).toBe(moduleRef.get(PublisherService))
			expect(publish).toHaveBeenCalledWith({
				// no request opened a scope: a worker's own publish is the system's
				actor: expect.objectContaining({
					actor_kind: 'system',
					actor_user_id: null,
				}),
				correlationId: undefined,
				data: {
					invoiceId: 'i-1',
				},
				name: 'invoice.sent',
				publishedAt: expect.any(String),
			})
		})

		it('needs EVENT_BUS_NAME at boot, like the publisher', async () => {
			delete process.env.EVENT_BUS_NAME

			await expect(
				Test.createTestingModule({
					imports: [
						WorkersModule.register({
							adapter: 'aws',
							project: 'platform',
						}),
					],
				}).compile(),
			).rejects.toThrow('[events] EVENT_BUS_NAME is not set')
		})
	})

	describe('infra registry', () => {
		it('records { project, bucket } of every register call', () => {
			WorkersModule.register({
				adapter: 'aws',
				infra: {
					bucket: 'files',
				},
				project: 'platform',
			})
			WorkersModule.register({
				adapter: 'aws',
				project: 'platform',
				source: 'workers',
			})

			expect(infraRegistry).toEqual([
				{
					bucket: 'files',
					project: 'platform',
				},
				{
					bucket: undefined,
					project: 'platform',
				},
			])
		})

		it('keeps the registry on globalThis under the nestjs-events symbol', () => {
			const scope = globalThis as Record<
				symbol,
				| {
						infra: unknown
				  }
				| undefined
			>

			expect(
				scope[Symbol.for('@turystack/nestjs-events:registries')]?.infra,
			).toBe(infraRegistry)
		})
	})
})
