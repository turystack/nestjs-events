import 'reflect-metadata'

import { fileURLToPath } from 'node:url'

import { Injectable } from '@nestjs/common'
import type { z } from 'zod'

import type { EventContract } from '@/contract/event.js'
import type {
	StreamHandlerOptions,
	StreamTable,
	TableChangeOf,
} from '@/workers/stream/stream.types.js'
import { HANDLER_METADATA } from '@/workers/workers.constants.js'
import { checkDeduplication } from '@/workers/workers.deduplication.js'
import type { HandlerInfra } from '@/workers/workers.infra.types.js'
import { canonicalSource } from '@/workers/workers.source.js'
import {
	type AllEventsHandlerOptions,
	type DeliveredEvent,
	EVENT_CONTRACT_SOURCES,
	type EventContractSource,
	type EventHandler,
	type EventHandlerOptions,
	type EventSource,
	type HandlerMetadata,
	type HandlerOptions,
	type InfraConfig,
	type MultiEventHandlerOptions,
	type ReceivedEvent,
	type StreamSource,
} from '@/workers/workers.types.js'
import { checkWhere, type HandlerWhere } from '@/workers/workers.where.js'

/** Constructor type for handler classes. */
export type HandlerConstructor = new (
	...constructorArguments: unknown[]
) => EventHandler

/**
 * Class decorator returned by {@link Handler}; checks `execute` against the
 * payload type `P`. Without a schema `P` is `never`, which accepts any
 * parameter — nothing validated the record, so there is no contract to hold
 * the handler to.
 */
export type HandlerDecorator<P> = <
	T extends new (
		...args: never[]
	) => EventHandler<P>,
>(
	target: T,
) => T

/**
 * Sources whose trigger lives in the third argument — an S3 path, a
 * schedule — so it is required, not optional.
 */
type TriggeredSource = Extract<
	EventSource,
	's3' | 'schedule' | 'S3' | 'SCHEDULE'
>

/** Payload type a schema enforces; `never` (unchecked) when there is none. */
type PayloadOf<S> = [
	S,
] extends [
	never,
]
	? never
	: S extends z.ZodSchema
		? z.infer<S>
		: never

type HandlerRegistries = {
	/**
	 * The file each `@Handler` class was declared in, as its stack frame
	 * shows it — what names its domain when the handlers are read from the
	 * registry instead of discovered from `dist/` (the architecture document).
	 * Optional: a registry an older copy of this package created has none.
	 */
	files?: Map<HandlerConstructor, string>
	handlers: Set<HandlerConstructor>
	/** Every `WorkersModule.register` call's project and infra. */
	infra: InfraConfig[]
	metadata: Map<HandlerConstructor, HandlerMetadata>
}

const REGISTRIES = Symbol.for('@turystack/nestjs-events:registries')

/**
 * Registries live on `globalThis` under a `Symbol.for` key, not in module
 * scope. The infra CLI imports the app's compiled handlers from its own copy
 * of this package; a second copy would otherwise hold a second, empty
 * registry and discovery would find nothing.
 */
const scope = globalThis as Record<symbol, HandlerRegistries | undefined>
scope[REGISTRIES] ??= {
	handlers: new Set(),
	infra: [],
	metadata: new Map(),
}
const registries = scope[REGISTRIES]

/** Internal registry of all `@Handler()` classes. */
export const handlerRegistry = registries.handlers

/** Internal registry mapping handler classes to their metadata. */
export const handlerMetadataRegistry = registries.metadata

/** Internal record of every `WorkersModule.register` infra config. */
export const infraRegistry = registries.infra

/** Internal map of each `@Handler` class to the file that declared it. */
registries.files ??= new Map()
export const handlerFileRegistry: Map<HandlerConstructor, string> =
	registries.files ?? new Map()

/** A stack frame's file: `at fn (/a/b.ts:1:2)`, `at file:///a/b.ts:1:2`. */
const FRAME_FILE = /(?:\(|at )((?:file:\/\/)?[^()\s]+?):\d+:\d+\)?\s*$/

/** This decorator's own frames, compiled or mapped back to the source. */
const OWN_FRAME = /workers\.decorator\.(?:[cm]?js|ts)$/

/**
 * The file that called `@Handler(...)` — the module declaring the class.
 * Read from the stack, never from `import.meta` (a bundle may be CommonJS);
 * `undefined` when the stack says nothing. Never throws.
 */
function callerFile(): string | undefined {
	try {
		const lines = (new Error().stack ?? '').split('\n').slice(1)
		for (const line of lines) {
			const match = FRAME_FILE.exec(line)
			const raw = match?.[1]
			if (!raw || raw.startsWith('node:') || OWN_FRAME.test(raw)) {
				continue
			}
			return raw.startsWith('file://') ? fileURLToPath(raw) : raw
		}
	} catch {
		return undefined
	}
	return undefined
}

/**
 * Class decorator that registers the class as a serverless event handler.
 *
 * Automatically applies `@Injectable()` and adds the class to the handler registry.
 * The class **must** implement `EventHandler` (i.e. an `execute(event)` method).
 *
 * Every source goes through EventBridge (AWS built-in adapter); the input is
 * normalized before reaching `execute`:
 * - `eventbridge` — the event `detail`, the rule invoking the function
 * - `eventbridge-sqs` — the event `detail`, through the handler's queue
 * - `s3` — `{ bucket, key, size, eTag }` of a file saved in the project
 *   bucket, through the handler's queue
 * - `schedule` — the scheduled `detail` (`aws.scheduler` / `aws.events`)
 *
 * One source reads a DynamoDB table's stream instead:
 * - `dynamodb-stream` — a `TableChange` (`created` / `updated` / `deleted`)
 *   per write to `{ table }`, validated by the table's declaration
 *
 * The uppercase spellings (`'EVENTBRIDGE-SQS'`, `'SCHEDULE'`, …) are
 * deprecated and still accepted: the decorator stores the lowercase name, so
 * the handler, its metadata and its generated infrastructure are the same.
 *
 * `eventbridge` and `eventbridge-sqs` take `{ event }` — an event from
 * `defineEvent` (`@turystack/nestjs-events`), the contract the producer
 * publishes with. Its `schema` validates every record and its `name` is the
 * bus rule's `DetailType`, so a renamed or reshaped event breaks the build of
 * both sides instead of silently never firing. Or they take
 * `{ events: [A, B] }`: one rule listing every `detail-type`, one queue, one
 * function, and `execute` receives `{ name, data }` — the event's name and
 * its payload parsed by that event's schema (the handler parses nothing).
 * `dynamodb-stream`
 * takes `{ table }` — the `@turystack/nestjs-database` DynamoDB table
 * definition. Every other source takes an optional `{ schema }`.
 *
 * Beside `{ event }` or `{ events }` they take an optional `{ where }`: a
 * content filter on the payload's fields, typed against the event's schema
 * (`where: { intent: ['event_ticket'] }`). It becomes part of the bus rule —
 * EventBridge drops the events that do not match — and a record that
 * reaches the function without matching it (a redrive, a direct
 * invocation) is skipped with a log, never handled. See `EventWhere`.
 *
 * `eventbridge` and `eventbridge-sqs` also take `{ allEvents: true }`: the
 * rule matches every event the project publishes (by `source` — the project,
 * or `trigger.sources`), and `execute` receives a `DeliveredEvent` —
 * `{ name, data, correlation_id?, actor?, published_at? }`, the payload and
 * what its envelope carried. The handler skips what it does not know.
 *
 * The **final unwrapped payload** is validated per record, and the decorator
 * is generic on the schema, so the class's `execute` parameter is checked
 * against `z.infer` of it at compile time — no `implements` clause needed.
 *
 * The third argument is deploy-only: it never changes runtime behaviour and is
 * read by the infra CLI (`nestjs-events generate`) to emit the SST code.
 * `s3` and `schedule` need it (their trigger lives there); for the bus
 * sources it is optional.
 *
 * @param source - Explicit trigger name from the adapter's source union ({@link EventSource}).
 * @param options - `{ event }` for EventBridge sources, `{ schema? }` otherwise.
 * @param infra - Deploy-only trigger, queue and function settings ({@link HandlerInfra}).
 *
 * @example
 * ```ts
 * import { Handler } from '@turystack/nestjs-events/workers'
 *
 * @Handler('eventbridge-sqs', { event: OrderCreated }, {
 *   queue: { maxConcurrency: 5 },
 * })
 * class ReserveStockHandler {
 *   async execute(event: EventPayload<typeof OrderCreated>) {}
 * }
 * ```
 */
export function Handler<Tbl extends StreamTable>(
	source: StreamSource,
	options: StreamHandlerOptions<Tbl>,
	infra?: HandlerInfra<StreamSource>,
): HandlerDecorator<TableChangeOf<Tbl>>
export function Handler(
	source: EventContractSource,
	options: AllEventsHandlerOptions,
	infra?: HandlerInfra<EventContractSource>,
): HandlerDecorator<DeliveredEvent>
export function Handler<const E extends readonly EventContract[]>(
	source: EventContractSource,
	options: MultiEventHandlerOptions<E>,
	infra?: HandlerInfra<EventContractSource>,
): HandlerDecorator<ReceivedEvent<E[number]>>
export function Handler<
	Src extends Exclude<EventSource, StreamSource>,
	S extends z.ZodSchema = never,
>(
	source: Src,
	// One signature, arguments shaped by the source, so a mistake is reported
	// for the source used: eventbridge[-sqs] need `{ event }`, s3 and schedule
	// need the trigger in the third argument, a custom source keeps both optional.
	...args: Src extends EventContractSource
		? [
				options: EventHandlerOptions<S>,
				infra?: HandlerInfra<Src>,
			]
		: Src extends TriggeredSource
			? [
					options: HandlerOptions<S> | undefined,
					infra: HandlerInfra<Src>,
				]
			: [
					options?: HandlerOptions<S>,
					infra?: HandlerInfra<Src>,
				]
): HandlerDecorator<Src extends EventContractSource ? z.infer<S> : PayloadOf<S>>
export function Handler(
	source: EventSource,
	options?:
		| AllEventsHandlerOptions
		| HandlerOptions
		| EventHandlerOptions
		| MultiEventHandlerOptions
		| StreamHandlerOptions,
	infra?: HandlerInfra<EventSource>,
): HandlerDecorator<never> {
	const event = options && 'event' in options ? options.event : undefined
	const events = options && 'events' in options ? options.events : undefined
	const table = options && 'table' in options ? options.table : undefined
	const allEvents =
		options && 'allEvents' in options ? options.allEvents : undefined
	const rawWhere =
		options && 'where' in options
			? (
					options as {
						where?: unknown
					}
				).where
			: undefined

	const canonical = canonicalSource(source)
	const needsEventContract = EVENT_CONTRACT_SOURCES.has(canonical)

	if (event && events) {
		throw new Error(
			`@Handler('${source}') takes { event } or { events }, not both`,
		)
	}

	if (allEvents !== undefined) {
		if (allEvents !== true) {
			throw new Error(
				`@Handler('${source}') { allEvents } is true or absent — a handler of some events lists them with { events }`,
			)
		}
		if (!needsEventContract) {
			throw new Error(
				`@Handler('${source}') takes no { allEvents } — only eventbridge and eventbridge-sqs consume published events`,
			)
		}
		if (event || events) {
			throw new Error(
				`@Handler('${source}') takes { allEvents } alone — not with { event } or { events }`,
			)
		}
	}

	if (events !== undefined) {
		if (!needsEventContract) {
			throw new Error(
				`@Handler('${source}') takes no { events } — only eventbridge and eventbridge-sqs consume published events`,
			)
		}
		checkEvents(source, events)
	}

	if (needsEventContract && !event && !events && !allEvents) {
		throw new Error(
			`@Handler('${source}') needs { event }, { events } or { allEvents: true } — an event defined with defineEvent is the contract between publisher and consumer`,
		)
	}

	let where: HandlerWhere | undefined
	if (rawWhere !== undefined) {
		if (!needsEventContract || !(event || events)) {
			throw new Error(
				`@Handler('${source}') takes no { where } — only a handler of { event } or { events } filters, on the fields of their schema`,
			)
		}
		where = checkWhere(
			source,
			rawWhere,
			events ??
				(event
					? [
							event,
						]
					: []),
		)
	}

	if (canonical === 'dynamodb-stream') {
		const hasStreamTable = isStreamTable(table)

		if (!hasStreamTable) {
			throw new Error(
				`@Handler('${source}') needs { table } — a DynamoDB table definition from @turystack/nestjs-database, whose declaration validates every change`,
			)
		}
	}

	const deduplication = options?.deduplication
	checkDeduplication(source, deduplication)

	const schema =
		event?.schema ??
		(options && 'schema' in options ? options.schema : undefined)

	const declaredIn = callerFile()

	return (target) => {
		Injectable()(target)
		handlerRegistry.add(target as unknown as HandlerConstructor)
		if (declaredIn) {
			handlerFileRegistry.set(
				target as unknown as HandlerConstructor,
				declaredIn,
			)
		}
		handlerMetadataRegistry.set(target as unknown as HandlerConstructor, {
			...(allEvents && {
				allEvents,
			}),
			...(deduplication && {
				deduplication,
			}),
			...(event && {
				event: event.name,
			}),
			...(events && {
				eventSchemas: new Map(
					events.map((item) => [
						item.name,
						item.schema,
					]),
				),
				events: events.map((item) => item.name),
			}),
			infra,
			schema,
			source: canonical,
			...(table && {
				table,
			}),
			...(where && {
				where,
			}),
		})
		Reflect.defineMetadata(HANDLER_METADATA, true, target)
		return target
	}
}

/**
 * A multi-event handler's events: at least one, each a `defineEvent`
 * contract, no name twice — the handler tells them apart by name.
 */
function checkEvents(source: string, events: readonly EventContract[]) {
	const isList = Array.isArray(events)
	if (!isList || events.length === 0) {
		throw new Error(
			`@Handler('${source}') needs { events } to list at least one event from defineEvent`,
		)
	}
	const names = new Set<string>()
	for (const item of events) {
		const isContract =
			typeof item?.name === 'string' &&
			item.name.length > 0 &&
			typeof (
				item.schema as
					| {
							safeParse?: unknown
					  }
					| undefined
			)?.safeParse === 'function'
		if (!isContract) {
			throw new Error(
				`@Handler('${source}') { events } holds something that is not an event from defineEvent`,
			)
		}
		if (names.has(item.name)) {
			throw new Error(
				`@Handler('${source}') { events } lists '${item.name}' twice — the handler tells the events apart by name`,
			)
		}
		names.add(item.name)
	}
}

/** A table definition has a name, its attributes and its key. */
function isStreamTable(value: unknown): value is StreamTable {
	const table = value as Partial<StreamTable> | undefined
	return (
		typeof table?.name === 'string' &&
		table.name.length > 0 &&
		typeof table.attributes === 'object' &&
		table.attributes !== null &&
		typeof table.key?.partition === 'string'
	)
}
