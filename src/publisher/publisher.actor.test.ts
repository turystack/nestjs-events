import { Test } from '@nestjs/testing'
import { ClockService, runWithContext } from '@turystack/nestjs-context'
import { fixedClock } from '@turystack/nestjs-context/testing'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { decodePayload, encodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import { AwsAdapter } from '@/publisher/aws/aws.adapter.js'
import { MemoryPublisherAdapter } from '@/publisher/memory/memory.adapter.js'
import type { OutgoingPublish } from '@/publisher/publisher.adapter.interface.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import { publishedEvents } from '@/testing/testing.published.js'
import { PublisherTestingModule } from '@/testing/testing.publisher.js'

const RoleUpdated = defineEvent(
	'iam.role_updated',
	z.object({
		identifier: z.string(),
	}),
)

/**
 * `runWithContext` of `@turystack/nestjs-context`, with the fields this
 * package reads structurally — a context package older than them still
 * opens the scope, the fields simply ride on the object.
 */
const run = runWithContext as unknown as <T>(
	context: Record<string, unknown>,
	callback: () => T,
) => T

async function publisher() {
	const adapter = new MemoryPublisherAdapter()
	const service = new PublisherService(adapter)
	await service.onModuleInit()
	return {
		adapter,
		service,
	}
}

describe('PublisherService — the actor block', () => {
	it('carries the signed-in person off the context: session, client, address and agent', async () => {
		const { adapter, service } = await publisher()

		run(
			{
				actor: {
					client: 'management_app',
					id: 'usr_1',
					sessionId: 'ses_1',
				},
				correlationId: 'req-1',
				ipAddress: '189.40.12.80',
				userAgent: 'Mozilla/5.0',
			},
			() =>
				service.publish(RoleUpdated, {
					identifier: 'rol_1#t1',
				}),
		)
		await service.flush()

		expect(adapter.records).toEqual([
			{
				actor: {
					actor_kind: 'user',
					actor_user_id: 'usr_1',
					client: 'management_app',
					ip_address: '189.40.12.80',
					session_id: 'ses_1',
					user_agent: 'Mozilla/5.0',
				},
				correlationId: 'req-1',
				data: {
					identifier: 'rol_1#t1',
				},
				name: 'iam.role_updated',
			},
		])
	})

	it('names the platform operator when the session acts as one', async () => {
		const { adapter, service } = await publisher()

		run(
			{
				actor: {
					client: 'backoffice',
					id: 'usr_9',
					kind: 'operator',
					sessionId: 'ses_9',
				},
				correlationId: 'req-9',
			},
			() =>
				service.publish(RoleUpdated, {
					identifier: 'rol_9',
				}),
		)
		await service.flush()

		expect(adapter.records[0].actor).toMatchObject({
			actor_kind: 'operator',
			actor_user_id: 'usr_9',
			client: 'backoffice',
		})
	})

	it('is the system, every field null, with no authenticated actor — a consumer or a job', async () => {
		const { adapter, service } = await publisher()

		run(
			{
				correlationId: 'req-from-the-original-action',
			},
			() =>
				service.publish(RoleUpdated, {
					identifier: 'rol_2',
				}),
		)
		await service.flush()

		expect(adapter.records[0]).toMatchObject({
			actor: {
				actor_kind: 'system',
				actor_user_id: null,
				client: null,
				ip_address: null,
				session_id: null,
				user_agent: null,
			},
			correlationId: 'req-from-the-original-action',
		})
	})

	it('is the provider when a webhook declared one, whoever else the context names', async () => {
		const { adapter, service } = await publisher()

		run(
			{
				actor: {
					id: 'usr_3',
				},
				correlationId: 'req-3',
				ipAddress: '3.3.3.3',
				provider: 'stripe',
			},
			() =>
				service.publish(RoleUpdated, {
					identifier: 'evt_3',
				}),
		)
		await service.flush()

		expect(adapter.records[0].actor).toEqual({
			actor_kind: 'provider',
			actor_user_id: null,
			client: null,
			ip_address: null,
			session_id: null,
			user_agent: null,
		})
	})

	it('is the system outside any scope', async () => {
		const { adapter, service } = await publisher()

		service.publish(RoleUpdated, {
			identifier: 'rol_4',
		})
		await service.flush()

		expect(adapter.records[0].actor?.actor_kind).toBe('system')
	})

	it('puts the block and the publish instant in the envelope the bus receives', async () => {
		const send = vi.fn(async () => ({
			Entries: [
				{
					EventId: 'e1',
				},
			],
			FailedEntryCount: 0,
		}))
		const adapter = new AwsAdapter({
			eventBridge: {
				busName: 'dev-acme-bus',
				client: {
					send,
				} as never,
				source: 'acme',
			},
		})
		const service = new PublisherService(adapter)
		await service.onModuleInit()

		run(
			{
				actor: {
					id: 'usr_5',
				},
				correlationId: 'req-5',
			},
			() =>
				service.publish(RoleUpdated, {
					identifier: 'rol_5',
				}),
		)
		await service.flush()

		const [[command]] = send.mock.calls as unknown as [
			[
				{
					input: {
						Entries: {
							Detail: string
						}[]
					}
				},
			],
		]
		const decoded = decodePayload(JSON.parse(command.input.Entries[0].Detail))

		expect(decoded).toEqual({
			actor: {
				actor_kind: 'user',
				actor_user_id: 'usr_5',
				client: null,
				ip_address: null,
				session_id: null,
				user_agent: null,
			},
			body: {
				identifier: 'rol_5',
			},
			correlationId: 'req-5',
			publishedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
		})
	})

	it('never takes the block from the caller: an actor written into the payload stays payload', async () => {
		const Loose = defineEvent(
			'iam.loose',
			z.object({
				actor_kind: z.string(),
				identifier: z.string(),
			}),
		)
		const sent: OutgoingPublish[] = []
		const service = new PublisherService({
			publish: async (input) => {
				sent.push(input)
			},
		})
		await service.onModuleInit()

		service.publish(Loose, {
			actor_kind: 'user',
			identifier: 'x',
		})
		await service.flush()

		expect(sent[0].actor?.actor_kind).toBe('system')
		expect(
			decodePayload(JSON.parse(encodePayload(sent[0].data, sent[0]))).actor
				?.actor_kind,
		).toBe('system')
	})
})

describe('PublisherService — what the payload says of the operation', () => {
	const NOW = new Date('2026-01-01T00:00:00.000Z')
	const RoleCreated = defineEvent(
		'iam.role_created',
		z.strictObject({
			actor: z.strictObject({
				kind: z.string(),
				user_id: z.string().nullable(),
			}),
			identifier: z.string(),
			occurred_at: z.date(),
			role_id: z.string(),
		}),
		{
			identifier: (fact) => [
				fact.role_id,
			],
		},
	)

	it('fills actor from the context, occurred_at from the app’s ClockService and the identifier from the event', async () => {
		const app = await Test.createTestingModule({
			imports: [
				PublisherTestingModule.register({
					project: 'acme',
				}),
			],
			providers: [
				{
					provide: ClockService,
					useValue: fixedClock(NOW),
				},
			],
		}).compile()
		await app.init()
		const row = {
			password_hash: 'x',
			role_id: 'rol_1',
		}

		run(
			{
				actor: {
					id: 'usr_1',
				},
			},
			() => app.get(PublisherService).publish(RoleCreated, row),
		)
		await app.close()

		expect(publishedEvents(app).of(RoleCreated)).toEqual([
			{
				actor: {
					kind: 'user',
					user_id: 'usr_1',
				},
				identifier: 'rol_1',
				occurred_at: NOW,
				role_id: 'rol_1',
			},
		])
	})
})
