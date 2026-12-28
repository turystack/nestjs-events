import 'reflect-metadata'

import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import type { EventPayload } from '@/contract/event.js'
import type { LegacyAwsEventSource, S3Object } from '@/workers/aws/aws.types.js'
import {
	Handler,
	type HandlerConstructor,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import type {
	HandlerInfra,
	InfraSourceMap,
	S3EventName,
	S3Trigger,
} from '@/workers/workers.infra.types.js'
import type { EventSource } from '@/workers/workers.types.js'

const OrderCreated = {
	name: 'order.created',
	schema: z.object({
		orderId: z.string(),
	}),
} as const

const REGISTRIES = Symbol.for('@turystack/nestjs-events:registries')

afterEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

/**
 * Compile-time cases. The function is never called: several of these would
 * throw at runtime, and what is under test is `pnpm typecheck` — an unused
 * `@ts-expect-error` (the call compiled) fails it.
 */
function typeCases() {
	// eventbridge without { event }
	// @ts-expect-error event sources need the event contract
	Handler('eventbridge')

	// @ts-expect-error event sources need the event contract
	Handler('eventbridge', {})

	// eventbridge-sqs with { schema } instead of { event }
	Handler('eventbridge-sqs', {
		// @ts-expect-error { schema } is for non-event sources
		schema: OrderCreated.schema,
	})

	// SNS, raw SQS and S3's native format are no longer sources
	// @ts-expect-error SQS is not a source any more
	Handler('SQS')

	// @ts-expect-error SNS is not a source any more
	Handler('SNS')

	// @ts-expect-error SNS-SQS is not a source any more
	Handler('SNS-SQS')

	// S3 takes { schema? } and needs trigger.path
	// @ts-expect-error S3 needs a trigger
	Handler('s3', {}, {})

	Handler(
		's3',
		{},
		{
			// @ts-expect-error trigger.path is required
			trigger: {},
		},
	)

	Handler(
		's3',
		{},
		{
			trigger: {
				events: [
					// @ts-expect-error only Object Created / Object Deleted
					'Object Restored',
				],
				path: 'uploads/',
			},
		},
	)

	Handler(
		's3',
		{},
		{
			trigger: {
				// @ts-expect-error events is a non-empty list
				events: [],
				path: 'uploads/',
			},
		},
	)

	Handler(
		's3',
		{
			// @ts-expect-error S3 takes { schema }, not { event }
			event: OrderCreated,
		},
		{
			trigger: {
				path: 'uploads/',
			},
		},
	)

	// s3 and schedule require the third argument (their trigger lives there)
	// @ts-expect-error S3 needs { trigger } as the third argument
	Handler('s3')

	// @ts-expect-error S3 needs { trigger } even with a schema
	Handler('s3', {
		schema: OrderCreated.schema,
	})

	// @ts-expect-error schedule needs { trigger } as the third argument
	Handler('schedule')

	// @ts-expect-error schedule needs { trigger } even with options
	Handler('schedule', {})

	// the deprecated uppercase spellings still compile, under the same rules
	Handler(
		'EVENTBRIDGE-SQS',
		{
			event: OrderCreated,
		},
		{
			queue: {
				maxReceive: 4,
			},
		},
	)

	// @ts-expect-error EVENTBRIDGE still needs the event contract
	Handler('EVENTBRIDGE')

	// @ts-expect-error SCHEDULE still needs { trigger } as the third argument
	Handler('SCHEDULE')

	Handler('S3', undefined, {
		trigger: {
			path: 'uploads/',
		},
	})

	// options are positional: undefined is fine when there is no schema
	Handler('s3', undefined, {
		trigger: {
			path: 'uploads/',
		},
	})
	Handler('schedule', undefined, {
		trigger: {
			schedule: 'rate(1 hour)',
		},
	})

	// A queue belongs to eventbridge-sqs only
	Handler(
		'eventbridge',
		{
			event: OrderCreated,
		},
		{
			// @ts-expect-error eventbridge (direct) has no queue
			queue: {},
		},
	)

	// schedule needs trigger.schedule
	// @ts-expect-error trigger is required
	Handler('schedule', {}, {})

	Handler(
		'schedule',
		{},
		{
			// @ts-expect-error trigger.schedule is required
			trigger: {},
		},
	)

	Handler(
		'schedule',
		{},
		{
			trigger: {
				// @ts-expect-error schedule must be rate(...) or cron(...)
				schedule: 'every 5 minutes',
			},
		},
	)

	// Durations and sizes use the SST spelling
	Handler(
		'eventbridge',
		{
			event: OrderCreated,
		},
		{
			function: {
				// @ts-expect-error memory needs a unit
				memory: '512',
			},
		},
	)

	Handler(
		'eventbridge',
		{
			event: OrderCreated,
		},
		{
			function: {
				// @ts-expect-error hours exceed a function timeout
				timeout: '1 hour',
			},
		},
	)

	// Same shape as the failing case above, with a valid value: it is the
	// value, not the shape, that breaks it
	Handler(
		'eventbridge',
		{
			event: OrderCreated,
		},
		{
			function: {
				memory: '512 MB',
				timeout: '15 minutes',
			},
		},
	)

	// execute must accept the event schema's payload
	// @ts-expect-error execute parameter is incompatible with the event schema
	@Handler('eventbridge', {
		event: OrderCreated,
	})
	class Mismatched {
		async execute(_event: { orderId: number }) {}
	}

	// execute must not demand fields the schema does not guarantee
	// (method bivariance would let this through; EventHandler uses property syntax)
	// @ts-expect-error execute demands a field the event schema lacks
	@Handler('eventbridge-sqs', {
		event: OrderCreated,
	})
	class Overreaching {
		async execute(_event: { orderId: string; tenant: string }) {}
	}

	// the same holds for a { schema } on a non-event source
	// @ts-expect-error execute demands a field the schema lacks
	@Handler(
		'schedule',
		{
			schema: OrderCreated.schema,
		},
		{
			trigger: {
				schedule: 'rate(1 hour)',
			},
		},
	)
	class OverreachingQueue {
		async execute(_event: { orderId: string; tenant: string }) {}
	}

	// without a schema nothing was validated, so any parameter type compiles
	@Handler('s3', undefined, {
		trigger: {
			path: 'raw/',
		},
	})
	class Unchecked {
		async execute(_event: { key: string }) {}
	}

	// Positive cases compile without a directive
	@Handler(
		'eventbridge-sqs',
		{
			event: OrderCreated,
		},
		{
			function: {
				architecture: 'x86_64',
				concurrency: {
					provisioned: 1,
					reserved: 5,
				},
				memory: '1 GB',
				timeout: '1 minute',
			},
			queue: {
				batchSize: 100,
				batchWindow: '5 seconds',
				maxConcurrency: 5,
				maxReceive: 4,
				visibilityTimeout: '1 hour',
			},
			trigger: {
				sources: [
					'orders-api',
				],
			},
		},
	)
	class Queued {
		async execute(_event: EventPayload<typeof OrderCreated>) {}
	}

	@Handler('eventbridge', {
		event: OrderCreated,
	})
	class Direct {
		async execute(_event: { orderId: string }) {}
	}

	@Handler(
		'schedule',
		{
			schema: z.object({
				kind: z.string(),
			}),
		},
		{
			trigger: {
				payload: {
					kind: 'nightly',
				},
				schedule: 'cron(0 3 * * ? *)',
				timezone: 'America/Sao_Paulo',
			},
		},
	)
	class Nightly {
		async execute(_event: { kind: string }) {}
	}

	@Handler(
		's3',
		{
			schema: z.object({
				key: z.string(),
			}),
		},
		{
			function: {
				timeout: '1 minute',
			},
			queue: {
				maxReceive: 5,
			},
			trigger: {
				events: [
					'Object Created',
					'Object Deleted',
				],
				path: 'avatars/',
				suffix: '.png',
			},
		},
	)
	class Avatar {
		async execute(_event: { key: string }) {}
	}

	// @ts-expect-error execute parameter is incompatible with the S3 schema
	@Handler(
		's3',
		{
			schema: z.object({
				key: z.string(),
			}),
		},
		{
			trigger: {
				path: 'avatars/',
			},
		},
	)
	class AvatarMismatch {
		async execute(_event: { key: number }) {}
	}

	// without a schema nothing validated the record: any parameter type is accepted
	@Handler(
		's3',
		{},
		{
			trigger: {
				path: 'raw/',
			},
		},
	)
	class Plain {
		async execute(_event: S3Object) {}
	}

	return [
		Mismatched,
		Queued,
		Direct,
		Nightly,
		Avatar,
		AvatarMismatch,
		Plain,
	]
}

describe('HandlerInfra', () => {
	it('the source union is the four EventBridge-backed sources and the DynamoDB stream', () => {
		expectTypeOf<EventSource>().toEqualTypeOf<
			| 'dynamodb-stream'
			| 'eventbridge'
			| 'eventbridge-sqs'
			| 's3'
			| 'schedule'
			| LegacyAwsEventSource
		>()
	})

	it('reads each deprecated uppercase source as its lowercase twin, same settings', () => {
		expectTypeOf<LegacyAwsEventSource>().toEqualTypeOf<
			'DYNAMODB-STREAM' | 'EVENTBRIDGE' | 'EVENTBRIDGE-SQS' | 'S3' | 'SCHEDULE'
		>()
		expectTypeOf<HandlerInfra<'EVENTBRIDGE-SQS'>>().toEqualTypeOf<
			InfraSourceMap['eventbridge-sqs']
		>()
		expectTypeOf<HandlerInfra<'DYNAMODB-STREAM'>>().toEqualTypeOf<
			InfraSourceMap['dynamodb-stream']
		>()
		expectTypeOf<HandlerInfra<'EVENTBRIDGE'>>().toEqualTypeOf<
			InfraSourceMap['eventbridge']
		>()
		expectTypeOf<HandlerInfra<'S3'>>().toEqualTypeOf<InfraSourceMap['s3']>()
		expectTypeOf<HandlerInfra<'SCHEDULE'>>().toEqualTypeOf<
			InfraSourceMap['schedule']
		>()
	})

	it('maps infra sources to their settings', () => {
		expectTypeOf<HandlerInfra<'eventbridge'>>().toEqualTypeOf<
			InfraSourceMap['eventbridge']
		>()
		expectTypeOf<HandlerInfra<'eventbridge-sqs'>>().toEqualTypeOf<
			InfraSourceMap['eventbridge-sqs']
		>()
		expectTypeOf<HandlerInfra<'schedule'>>().toEqualTypeOf<
			InfraSourceMap['schedule']
		>()
		expectTypeOf<HandlerInfra<'s3'>>().toEqualTypeOf<InfraSourceMap['s3']>()
		expectTypeOf<InfraSourceMap['s3']['trigger']>().toEqualTypeOf<S3Trigger>()
		expectTypeOf<S3EventName>().toEqualTypeOf<
			'Object Created' | 'Object Deleted'
		>()
	})

	it('keeps the compile-time cases alive', () => {
		expect(typeCases).toBeTypeOf('function')
	})
})

/** `Handler` with the per-source argument shapes erased, for runtime-only misuse. */
const untyped = Handler as unknown as (...args: unknown[]) => unknown

describe('@Handler with infra', () => {
	it.each([
		'eventbridge',
		'eventbridge-sqs',
	])('throws for %s without an event', (source) => {
		expect(() => untyped(source)).toThrow(
			`@Handler('${source}') needs { event }, { events } or { allEvents: true } — an event defined with defineEvent is the contract between publisher and consumer`,
		)
		expect(() =>
			untyped(source, {
				schema: OrderCreated.schema,
			}),
		).toThrow('needs { event }')
	})

	it('stores event name, event schema, infra and source', () => {
		const infra = {
			queue: {
				maxConcurrency: 5,
			},
		}

		@Handler(
			'eventbridge-sqs',
			{
				event: OrderCreated,
			},
			infra,
		)
		class ReserveStock {
			async execute(_event: EventPayload<typeof OrderCreated>) {}
		}

		expect(
			handlerMetadataRegistry.get(
				ReserveStock as unknown as HandlerConstructor,
			),
		).toEqual({
			event: 'order.created',
			infra,
			schema: OrderCreated.schema,
			source: 'eventbridge-sqs',
		})
	})

	it('stores schedule infra without an event', () => {
		const infra = {
			trigger: {
				schedule: 'rate(1 hour)',
			},
		} as const

		@Handler('schedule', {}, infra)
		class Hourly {
			async execute() {}
		}

		const metadata = handlerMetadataRegistry.get(
			Hourly as unknown as HandlerConstructor,
		)

		expect(metadata).toEqual({
			infra,
			schema: undefined,
			source: 'schedule',
		})
		expect(metadata).not.toHaveProperty('event')
	})

	it('keeps the registries on globalThis under Symbol.for', () => {
		const scope = globalThis as Record<
			symbol,
			| {
					handlers: unknown
					metadata: unknown
			  }
			| undefined
		>

		expect(scope[REGISTRIES]?.handlers).toBe(handlerRegistry)
		expect(scope[REGISTRIES]?.metadata).toBe(handlerMetadataRegistry)
	})
})
