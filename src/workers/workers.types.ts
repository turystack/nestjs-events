import type { z } from 'zod'

import type { EnvelopeActor } from '@/contract/actor.js'
import type { EventContract } from '@/contract/event.js'
import type { PublisherModuleOptions } from '@/publisher/publisher.types.js'
import type {
	AwsEventSource,
	LegacyAwsEventSource,
} from '@/workers/aws/aws.types.js'
import type { StreamTable } from '@/workers/stream/stream.types.js'
import type { HandlerDeduplication } from '@/workers/workers.deduplication.js'
import type { InfraSourceMap } from '@/workers/workers.infra.types.js'
import type { CanonicalSource } from '@/workers/workers.source.js'
import type {
	EventWhere,
	HandlerWhere,
	WhereOf,
} from '@/workers/workers.where.js'

/**
 * Registry of source unions per adapter. Each adapter types `@Handler` by
 * contributing its own explicit trigger names here — the built-in AWS adapter
 * ships `aws` — its lowercase names, plus the deprecated uppercase ones
 * ({@link LegacyAwsEventSource}) still accepted. A custom adapter package
 * augments this interface with its own key to extend the `@Handler` union.
 */
export interface ServerlessSourceMap {
	aws: AwsEventSource | LegacyAwsEventSource
}

/**
 * Union of every installed adapter's trigger names. With only the built-in
 * AWS adapter this is {@link AwsEventSource}: `dynamodb-stream`,
 * `eventbridge`, `eventbridge-sqs`, `s3`, `schedule` — and, deprecated, their
 * uppercase spellings (`'EVENTBRIDGE-SQS'`), read as the lowercase ones.
 */
export type EventSource = ServerlessSourceMap[keyof ServerlessSourceMap]

/** Contract that all `@Handler()` classes must implement. */
export interface EventHandler<T = unknown> {
	// Property syntax, not method syntax: methods are bivariant, which would
	// let `execute` demand fields the event's schema does not have.
	execute: (event: T, envelope: EventEnvelope) => Promise<void>
}

/**
 * What travelled beside the payload, the second argument of every `execute`.
 * Empty for a source that is no event of the bus (a schedule, a stream).
 */
export type EventEnvelope = {
	/** The correlation id of the operation that published, when it had one. */
	correlation_id?: string
	/**
	 * Who acted in that operation; absent when the publisher sent no block, or
	 * one that was refused (`actor_rejected`).
	 */
	actor?: EnvelopeActor
	/**
	 * The envelope carried an actor block that was malformed or inconsistent:
	 * someone may have acted, and a trail must not say it was the system.
	 */
	actor_rejected?: true
	/** When the publisher ran `publish()` (ISO 8601), when it said. */
	published_at?: string
}

/**
 * The source a table's stream drives, so it takes `{ table }`.
 * `'DYNAMODB-STREAM'` is its deprecated spelling.
 */
export type StreamSource = 'dynamodb-stream' | 'DYNAMODB-STREAM'

/**
 * Sources whose payload is a published event, so they take `{ event }`.
 * `'EVENTBRIDGE'` and `'EVENTBRIDGE-SQS'` are their deprecated spellings.
 */
export type EventContractSource =
	| 'eventbridge'
	| 'eventbridge-sqs'
	| 'EVENTBRIDGE'
	| 'EVENTBRIDGE-SQS'

/** The {@link EventContractSource}s, by the lowercase name a source is read as. */
export const EVENT_CONTRACT_SOURCES: ReadonlySet<string> = new Set<
	Lowercase<EventContractSource>
>([
	'eventbridge',
	'eventbridge-sqs',
])

/** `@Handler` options for {@link EventContractSource} sources. */
export type EventHandlerOptions<S extends z.ZodSchema = z.ZodSchema> = {
	/** The one event this handler consumes. */
	event: EventContract<string, S>
	/**
	 * Content filter: only the events whose payload matches reach the
	 * handler — EventBridge drops the rest at the rule. Fields of the event's
	 * payload, values of each field's type (see {@link EventWhere}).
	 *
	 * @example `where: { intent: ['event_ticket'] }`
	 */
	where?: NoInfer<EventWhere<z.input<S>>>
	/** Turns the delivery deduplication off — see {@link HandlerDeduplication}. */
	deduplication?: HandlerDeduplication
}

/**
 * `@Handler` options of a handler that consumes several events: one rule
 * whose pattern lists every `detail-type`, one queue, one function. The
 * handler receives each as a {@link ReceivedEvent} — its name and its
 * payload parsed by that event's schema — and tells them apart by `name`.
 */
export type MultiEventHandlerOptions<
	E extends readonly EventContract[] = readonly EventContract[],
> = {
	/** The events this handler consumes, at least one, each name once. */
	events: E
	/**
	 * Content filter for every listed event: only fields **all** of them
	 * have, values of each field's type (see {@link WhereOf}). One rule, so
	 * one filter.
	 */
	where?: NoInfer<WhereOf<E[number]>>
	/** Turns the delivery deduplication off — see {@link HandlerDeduplication}. */
	deduplication?: HandlerDeduplication
}

/**
 * One event as a multi-event handler receives it: the event's name (the
 * EventBridge `detail-type`, the `name` of its `defineEvent`) and its payload
 * parsed by that event's schema (`z.output`) — the handler never parses it
 * again, so a transform runs once.
 */
export type ReceivedEvent<E extends EventContract = EventContract> =
	E extends EventContract
		? {
				data: z.output<E['schema']>
				name: E['name']
			}
		: never

/**
 * `@Handler` options of a handler that consumes **every** event the project
 * publishes: one rule matching the bus by `source` alone (the project, or
 * `trigger.sources`), one queue, one function. The handler receives each as
 * a {@link DeliveredEvent} and decides by `name` what it handles — an event
 * it does not know is its to skip, not a failure. For a consumer of the
 * whole stream, like an audit trail; a handler of named events lists them
 * with `{ events }`.
 */
export type AllEventsHandlerOptions = {
	allEvents: true
	/** Turns the delivery deduplication off — see {@link HandlerDeduplication}. */
	deduplication?: HandlerDeduplication
}

/**
 * One event as an all-events handler receives it: its name, its payload as
 * published (unparsed: no schema is known here), and what the envelope
 * carried beside it.
 */
export type DeliveredEvent = EventEnvelope & {
	/** The EventBridge `detail-type` — the `name` of its `defineEvent`. */
	name: string
	/** The payload exactly as the publisher passed it. */
	data: unknown
}

/** `@Handler` options for every other source. */
export type HandlerOptions<S extends z.ZodSchema = z.ZodSchema> = {
	/** Zod schema for event payload validation. */
	schema?: S
	/** Turns the delivery deduplication off — see {@link HandlerDeduplication}. */
	deduplication?: HandlerDeduplication
}

/** Internal metadata stored by the {@link Handler} decorator. */
export type HandlerMetadata = {
	/** Present only when the handler turned deduplication off, with why. */
	deduplication?: HandlerDeduplication
	/** The handler consumes every event of the bus (`{ allEvents: true }`). */
	allEvents?: true
	/** Name of the consumed event, for {@link EventContractSource} sources. */
	event?: string
	/** The consumed events by name, for a multi-event handler (`{ events }`). */
	events?: string[]
	/** Each consumed event's schema by name, for a multi-event handler. */
	eventSchemas?: ReadonlyMap<string, z.ZodType>
	/** Deploy-only settings from the third `@Handler` argument. */
	infra?: InfraSourceMap[keyof InfraSourceMap]
	/** Zod schema for event payload validation. */
	schema?: z.ZodSchema
	/**
	 * Agnostic event source, always in its lowercase spelling — a deprecated
	 * uppercase name given to `@Handler` is stored lowercased.
	 */
	source: CanonicalSource<EventSource>
	/** The table whose stream drives a {@link StreamSource} handler. */
	table?: StreamTable
	/**
	 * The content filter of an `{ event }` / `{ events }` handler, checked
	 * and with its fields sorted: written into the bus rule, and checked
	 * again on every record that arrives.
	 */
	where?: HandlerWhere
}

/** Options for {@link WorkersModule.register} — what the workers app declares. */
export type WorkersModuleOptions = PublisherModuleOptions & {
	/**
	 * Deploy-only: the resources the workers stack creates, read by the infra
	 * CLI, never at runtime. Every resource is named `<stage>-<project>-…-<type>`;
	 * the bus is always `<stage>-<project>-bus`.
	 */
	infra?: WorkersInfraOptions
}

/** The workers stack's shared resources. */
export type WorkersInfraOptions = {
	/**
	 * The project's main bucket, created by the stack — `s3` handlers listen
	 * to paths in it. Its name gets a short stable hash, since bucket names
	 * are global. Omit it and no bucket is created.
	 */
	bucket?: string
	/**
	 * Every function runs as the role `@turystack/infra` creates for
	 * `workers()`, read from SSM `WORKERS_ROLE_ARN` (outside `sst dev`). Omit
	 * it and the stack creates the one role itself.
	 */
	role?: boolean
	/**
	 * Every function joins the VPC `@turystack/infra` creates, read from SSM
	 * `WORKERS_VPC_SUBNETS` and `WORKERS_VPC_SECURITY_GROUPS` (outside
	 * `sst dev`). Omit it and no function joins one.
	 */
	vpc?: boolean
}

/** What the infra CLI reads from `WorkersModule.register`: project plus infra. */
export type InfraConfig = WorkersInfraOptions & {
	project: string
}
