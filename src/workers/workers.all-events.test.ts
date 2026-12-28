import { Module } from '@nestjs/common'
import { getCurrentContext } from '@turystack/nestjs-context'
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

import {
	type ActorContext,
	actorOfContext,
	type EnvelopeActor,
} from '@/contract/actor.js'
import { encodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import { architectureOf } from '@/infra/infra.architecture.js'
import { eventPatternOf } from '@/infra/infra.local.js'
import { planInfra } from '@/infra/infra.plan.js'
import { renderGenerated } from '@/infra/infra.render.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'
import type { DeliveredEvent, EventEnvelope } from '@/workers/workers.types.js'

let busName: string | undefined
beforeAll(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-acme-bus'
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
afterEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

const ACTOR: EnvelopeActor = {
	actor_kind: 'user',
	actor_user_id: 'usr_1',
	client: 'console',
	ip_address: '189.40.12.80',
	session_id: 'ses_1',
	user_agent: 'Mozilla/5.0',
}

function record(
	name: string | undefined,
	data: unknown,
	messageId: string,
	meta: Parameters<typeof encodePayload>[1] = {},
) {
	return {
		body: JSON.stringify({
			detail: JSON.parse(encodePayload(data, meta)),
			...(name !== undefined && {
				'detail-type': name,
			}),
			id: `eb-${messageId}`,
			source: 'acme',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

function lambdaOf(handlerClass: new (...args: never[]) => unknown) {
	@Module({
		imports: [
			WorkersModule.register({
				project: 'acme',
			}),
		],
		providers: [
			handlerClass,
		],
	})
	class AppModule {}

	return Serverless.create(AppModule)
}

describe("@Handler('eventbridge-sqs', { allEvents: true })", () => {
	it('records the handler as one of every event, with no event list', () => {
		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class RecordTrailHandler {
			async execute(_event: DeliveredEvent) {}
		}

		const metadata = handlerMetadataRegistry.get(RecordTrailHandler as never)

		expect(metadata).toMatchObject({
			allEvents: true,
			source: 'eventbridge-sqs',
		})
		expect(metadata?.event).toBeUndefined()
		expect(metadata?.events).toBeUndefined()
	})

	it('hands every event as { name, data, correlation_id, actor, published_at } — the envelope beside the payload', async () => {
		const received: DeliveredEvent[] = []

		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class RecordTrailHandler {
			async execute(event: DeliveredEvent) {
				received.push(event)
			}
		}

		const result = await lambdaOf(RecordTrailHandler)(
			{
				Records: [
					record(
						'iam.role_updated',
						{
							identifier: 'rol_1#t1',
							paid_at: new Date('2026-09-24T16:02:08.000Z'),
						},
						'm-1',
						{
							actor: ACTOR,
							correlationId: 'req-1',
							publishedAt: '2026-09-24T16:02:08.000Z',
						},
					),
					record(
						'iam.anything_else',
						{
							identifier: 'x',
						},
						'm-2',
					),
				],
			},
			{},
		)

		expect(result).toBeUndefined()
		expect(received).toEqual([
			{
				actor: ACTOR,
				correlation_id: 'req-1',
				data: {
					identifier: 'rol_1#t1',
					paid_at: new Date('2026-09-24T16:02:08.000Z'),
				},
				name: 'iam.role_updated',
				published_at: '2026-09-24T16:02:08.000Z',
			},
			{
				data: {
					identifier: 'x',
				},
				name: 'iam.anything_else',
			},
		])
	})

	it('drops an actor block that is not consistent, rather than trust half of it', async () => {
		const received: DeliveredEvent[] = []

		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class RecordTrailHandler {
			async execute(event: DeliveredEvent) {
				received.push(event)
			}
		}

		await lambdaOf(RecordTrailHandler)(
			{
				Records: [
					record(
						'iam.role_updated',
						{
							identifier: 'a',
						},
						'm-1',
						{
							actor: {
								...ACTOR,
								actor_kind: 'system',
							},
						},
					),
				],
			},
			{},
		)

		expect(received[0].actor).toBeUndefined()
		expect(received[0].actor_rejected).toBe(true)
	})

	it('fails a record with no detail-type: it is no published event', async () => {
		const execute = vi.fn(async () => undefined)

		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class RecordTrailHandler {
			execute = execute
		}

		const result = await lambdaOf(RecordTrailHandler)(
			{
				Records: [
					record(
						undefined,
						{
							identifier: 'a',
						},
						'no-name',
					),
				],
			},
			{},
		)

		expect(result).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'no-name',
				},
			],
		})
		expect(execute).not.toHaveBeenCalled()
	})

	it('returns a record whose handler threw to its queue, and keeps the others', async () => {
		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class RecordTrailHandler {
			async execute(event: DeliveredEvent) {
				if (event.name === 'iam.broken') {
					throw new Error('database down')
				}
			}
		}

		const result = await lambdaOf(RecordTrailHandler)(
			{
				Records: [
					record(
						'iam.broken',
						{
							identifier: 'a',
						},
						'm-1',
					),
					record(
						'iam.fine',
						{
							identifier: 'b',
						},
						'm-2',
					),
				],
			},
			{},
		)

		expect(result).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'm-1',
				},
			],
		})
	})

	it.each([
		[
			'with { event }',
			{
				allEvents: true,
				event: defineEvent('a.b', z.object({})),
			},
			'takes { allEvents } alone',
		],
		[
			'not true',
			{
				allEvents: false,
			},
			'{ allEvents } is true or absent',
		],
	])('refuses { allEvents } %s', (_label, options, message) => {
		expect(() => Handler('eventbridge-sqs', options as never)).toThrow(message)
	})

	it('refuses { allEvents } on a source that consumes no published event', () => {
		expect(() =>
			Handler(
				'schedule',
				{
					allEvents: true,
				} as never,
				{
					trigger: {
						schedule: 'rate(5 minutes)',
					},
				},
			),
		).toThrow('takes no { allEvents }')
	})
})

describe('what a handler publishes in turn', () => {
	it('inherits the correlation id of the original action, and no actor: it is the system’s', async () => {
		const seen: {
			actor: EnvelopeActor
			correlationId?: string
		}[] = []

		@Handler('eventbridge-sqs', {
			allEvents: true,
		})
		class DerivedWriteHandler {
			async execute(_event: DeliveredEvent) {
				// exactly what the publisher reads at publish() time
				const context = getCurrentContext()
				seen.push({
					actor: actorOfContext(context as ActorContext | undefined),
					correlationId: context?.correlationId,
				})
			}
		}

		await lambdaOf(DerivedWriteHandler)(
			{
				Records: [
					record(
						'iam.role_updated',
						{
							identifier: 'a',
						},
						'm-1',
						{
							actor: ACTOR,
							correlationId: 'req-person',
						},
					),
				],
			},
			{},
		)

		expect(seen).toEqual([
			{
				actor: {
					actor_kind: 'system',
					actor_user_id: null,
					client: null,
					ip_address: null,
					session_id: null,
					user_agent: null,
				},
				correlationId: 'req-person',
			},
		])
	})
})

describe('an { allEvents } handler on the stack', () => {
	function planOf(infra?: unknown) {
		return planInfra({
			config: {
				project: 'acme',
			},
			domainCodes: {
				audit: 'adt',
			},
			envKeys: [
				'DATABASE_URL',
			],
			handlers: [
				{
					className: 'RecordAuditEventHandler',
					file: 'dist/domains/audit/record-audit-event.handler.js',
					metadata: {
						allEvents: true,
						infra: infra as never,
						source: 'eventbridge-sqs',
					},
				},
			],
		})
	}

	it('is one rule matching the project source alone, one queue, one function', () => {
		const plan = planOf()
		const [handler] = plan.handlers

		expect(handler).toMatchObject({
			domain: 'adt',
			kind: 'eventbridge-sqs',
			pattern: {
				source: [
					'acme',
				],
			},
			slug: 'record-audit-event',
		})
		expect(
			(
				handler as {
					pattern: {
						detailType?: string[]
					}
				}
			).pattern.detailType,
		).toBeUndefined()
		expect(
			eventPatternOf(
				(
					handler as {
						pattern: {
							source?: string[]
						}
					}
				).pattern,
			),
		).toBe('{"source":["acme"]}')
		expect(renderGenerated(plan)).toContain('source: [')
		expect(architectureOf(plan).handlers[0].trigger).toEqual({
			allEvents: true,
			detailTypes: [],
			sources: [
				'acme',
			],
			type: 'event',
		})
	})

	it('matches the sources the trigger names instead, and checks them', () => {
		expect(
			planOf({
				trigger: {
					sources: [
						'acme-api',
						'acme-api',
					],
				},
			}).handlers[0],
		).toMatchObject({
			pattern: {
				source: [
					'acme-api',
				],
			},
		})
		expect(() =>
			planOf({
				trigger: {
					sources: [],
				},
			}),
		).toThrow('Invalid @Handler infrastructure')
	})
})

describe('the envelope, second argument of every execute', () => {
	const RoleUpdated = defineEvent(
		'iam.role_updated',
		z.object({
			identifier: z.string(),
		}),
	)

	it('tells the handler of one event who acted, in which operation and when', async () => {
		const received: EventEnvelope[] = []

		@Handler('eventbridge-sqs', {
			event: RoleUpdated,
		})
		class OpenChatHandler {
			async execute(_fact: unknown, envelope: EventEnvelope) {
				received.push(envelope)
			}
		}

		const result = await lambdaOf(OpenChatHandler)(
			{
				Records: [
					record(
						'iam.role_updated',
						{
							identifier: 'rol_1#t1',
						},
						'msg-1',
						{
							actor: ACTOR,
							correlationId: 'req-1',
							publishedAt: '2026-12-21T12:00:00.000Z',
						},
					),
					record(
						'iam.role_updated',
						{
							identifier: 'rol_1#t2',
						},
						'msg-2',
					),
				],
			},
			{},
		)

		expect(result).toBeUndefined()
		expect(received).toEqual([
			{
				actor: ACTOR,
				correlation_id: 'req-1',
				published_at: '2026-12-21T12:00:00.000Z',
			},
			{},
		])
	})
})
