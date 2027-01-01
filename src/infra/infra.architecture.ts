import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import {
	clearEventArchitecture,
	recordedEvents,
} from '@/contract/event.registry.js'
import {
	type DiscoveredHandler,
	discoverHandlers,
} from '@/infra/infra.discover.js'
import { findWorkspaceRoot } from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'
import { LOCAL_ASYNC_RETRIES } from '@/infra/infra.local.js'
import {
	busName,
	type HandlerResourceType,
	handlerNameOf,
	readDomainCodes,
	workersBundleName,
	workersResourceName,
} from '@/infra/infra.names.js'
import { outboxRelayHandler } from '@/infra/infra.outbox.js'
import {
	durationSeconds,
	type InfraPlan,
	type PlannedHandler,
	planInfra,
	STREAM_DEFAULTS,
} from '@/infra/infra.plan.js'
import {
	type HandlerConstructor,
	handlerFileRegistry,
	handlerMetadataRegistry,
	handlerRegistry,
	infraRegistry,
} from '@/workers/workers.decorator.js'
import type { InfraConfig } from '@/workers/workers.types.js'
import type { HandlerWhere } from '@/workers/workers.where.js'

/**
 * The workers stack as data, for a reader that is not SST: what each
 * handler listens to, how it is delivered, and the name of every resource
 * on each stage — the same name functions `deploy` and `local` use. The
 * project's blueprint reads it to draw its Architecture page; nothing here
 * talks to AWS.
 */

/** The version of the JSON {@link architectureOf} returns. */
export const ARCHITECTURE_SCHEMA = 'turystack.architecture/1'

/** The stages whose names the file carries: the emulator's and the deploys'. */
export const ARCHITECTURE_STAGES: readonly string[] = [
	'local',
	'dev',
	'prd',
]

/** What starts a handler. */
export type ArchitectureTrigger =
	| {
			type: 'event'
			/**
			 * EventBridge `detail-type`s — the events' names; empty for a
			 * handler of every event (`allEvents`), matched by `sources`.
			 */
			detailTypes: string[]
			/** The handler takes every event its `sources` publish. */
			allEvents?: true
			sources?: string[]
			/**
			 * The handler's content filter, as declared (`@Handler`'s
			 * `where`): payload field → a list of values,
			 * `{ 'anything-but': [...] }` or `{ exists }`. Absent without one.
			 */
			where?: HandlerWhere
	  }
	| {
			type: 'schedule'
			/** `cron(…)` or `rate(…)`, as EventBridge Scheduler reads it. */
			expression: string
			/** IANA timezone; UTC when absent. */
			timezone?: string
	  }
	| {
			type: 's3'
			events: string[]
			path: string
			suffix?: string
	  }
	| {
			type: 'stream'
			/** The table's logical name. */
			table: string
			changes: string[]
			batchSize: number
	  }

/** How a failed delivery is retried before it lands in the DLQ. */
export type ArchitectureDelivery =
	| {
			type: 'queue'
			batchSize: number
			batchWindowSeconds?: number
			maxConcurrency?: number
			/** Receives before SQS moves the message to the DLQ. */
			maxReceive: number
			visibilityTimeoutSeconds: number
	  }
	| {
			type: 'async'
			/** Lambda's own retries of an async invocation. */
			retries: number
	  }
	| {
			type: 'stream'
			maxRecordAgeSeconds: number
			maxRetries: number
	  }

/** One handler's resources on one stage. */
export type ArchitectureNames = {
	dlq: string
	function: string
	logGroup: string
	queue?: string
	rule?: string
	schedule?: string
}

export type ArchitectureHandler = {
	delivery: ArchitectureDelivery
	/** The 3-letter domain code. */
	domain: string
	function: {
		architecture: 'arm64' | 'x86_64'
		memoryMegabytes: number
		timeoutSeconds: number
	}
	/** The `@Handler` class name. */
	id: string
	kind: PlannedHandler['kind']
	/** `<dom>-<handler>`: the middle of every resource name. */
	name: string
	/** By stage. */
	names: Record<string, ArchitectureNames>
	slug: string
	trigger: ArchitectureTrigger
}

/** A DynamoDB table some handler reads the change stream of. */
export type ArchitectureTable = {
	/** The `@Handler` ids reading its stream. */
	handlers: string[]
	/** The table's logical name. */
	name: string
	/** The SSM key holding its stream ARN on a stage. */
	stream: string
}

export type Architecture = {
	/** The project bucket's short name, when the workers app has one. */
	bucket?: string
	/** The bus, by stage. */
	bus: Record<string, string>
	handlers: ArchitectureHandler[]
	project: string
	schema: typeof ARCHITECTURE_SCHEMA
	stages: string[]
	tables: ArchitectureTable[]
}

function megabytes(size: string): number {
	const match = /^(\d+(?:\.\d+)?) (MB|GB)$/.exec(size)
	if (!match) {
		return Number.NaN
	}
	return Number(match[1]) * (match[2] === 'GB' ? 1024 : 1)
}

function triggerOf(handler: PlannedHandler): ArchitectureTrigger {
	switch (handler.kind) {
		case 'eventbridge':
		case 'eventbridge-sqs':
			return {
				detailTypes: [
					...(handler.pattern.detailType ?? []),
				],
				type: 'event',
				...(!handler.pattern.detailType && {
					allEvents: true,
				}),
				...(handler.pattern.source && {
					sources: [
						...handler.pattern.source,
					],
				}),
				...(handler.where && {
					where: handler.where,
				}),
			}
		case 'schedule':
			return {
				expression: handler.schedule,
				type: 'schedule',
				...(handler.timezone && {
					timezone: handler.timezone,
				}),
			}
		case 's3':
			return {
				events: [
					...handler.events,
				],
				path: handler.path,
				type: 's3',
				...(handler.suffix && {
					suffix: handler.suffix,
				}),
			}
		case 'dynamodb-stream':
			return {
				batchSize: handler.batchSize,
				changes: [
					...handler.changes,
				],
				table: handler.table,
				type: 'stream',
			}
	}
}

function deliveryOf(handler: PlannedHandler): ArchitectureDelivery {
	if (handler.kind === 'eventbridge-sqs' || handler.kind === 's3') {
		const { queue } = handler
		return {
			batchSize: queue.batchSize,
			maxReceive: queue.maxReceive,
			type: 'queue',
			visibilityTimeoutSeconds: durationSeconds(queue.visibilityTimeout),
			...(queue.batchWindow && {
				batchWindowSeconds: durationSeconds(queue.batchWindow),
			}),
			...(queue.maxConcurrency !== undefined && {
				maxConcurrency: queue.maxConcurrency,
			}),
		}
	}
	if (handler.kind === 'dynamodb-stream') {
		return {
			maxRecordAgeSeconds: STREAM_DEFAULTS.maxRecordAgeSeconds,
			maxRetries: STREAM_DEFAULTS.maxRetries,
			type: 'stream',
		}
	}
	return {
		retries: LOCAL_ASYNC_RETRIES,
		type: 'async',
	}
}

function namesOf(
	stage: string,
	project: string,
	handler: PlannedHandler,
): ArchitectureNames {
	const name = (type: HandlerResourceType) =>
		workersResourceName(
			stage,
			project,
			handler.domain,
			handlerNameOf(handler, type),
			type,
		)
	const fn = name('fn')
	const hasQueue = handler.kind === 'eventbridge-sqs' || handler.kind === 's3'
	const hasRule = hasQueue || handler.kind === 'eventbridge'
	return {
		dlq: name('dlq'),
		function: fn,
		logGroup: `/aws/lambda/${fn}`,
		...(hasQueue && {
			queue: name('q'),
		}),
		...(hasRule && {
			rule: name('rule'),
		}),
		...(handler.kind === 'schedule' && {
			schedule: name('sch'),
		}),
	}
}

/**
 * The plan as an {@link Architecture}: one entry per handler with its
 * trigger, its delivery and its resource names on every stage of `stages`,
 * the bus per stage and the tables whose streams are read.
 */
export function architectureOf(
	plan: InfraPlan,
	options: {
		stages?: readonly string[]
	} = {},
): Architecture {
	const stages = [
		...(options.stages ?? ARCHITECTURE_STAGES),
	]
	const tables = new Map<string, ArchitectureTable>()
	for (const handler of plan.handlers) {
		if (handler.kind !== 'dynamodb-stream') {
			continue
		}
		const table = tables.get(handler.table) ?? {
			handlers: [],
			name: handler.table,
			stream: handler.stream,
		}
		table.handlers.push(handler.id)
		tables.set(handler.table, table)
	}
	return {
		bus: Object.fromEntries(
			stages.map((stage) => [
				stage,
				busName(stage, plan.project),
			]),
		),
		handlers: plan.handlers.map((handler) => ({
			delivery: deliveryOf(handler),
			domain: handler.domain,
			function: {
				architecture: handler.function.architecture,
				memoryMegabytes: megabytes(handler.function.memory),
				timeoutSeconds: durationSeconds(handler.function.timeout),
			},
			id: handler.id,
			kind: handler.kind,
			name: workersBundleName(handler.domain, handler.slug),
			names: Object.fromEntries(
				stages.map((stage) => [
					stage,
					namesOf(stage, plan.project, handler),
				]),
			),
			slug: handler.slug,
			trigger: triggerOf(handler),
		})),
		project: plan.project,
		schema: ARCHITECTURE_SCHEMA,
		stages,
		tables: [
			...tables.values(),
		].sort((a, b) => a.name.localeCompare(b.name)),
		...(plan.bucket !== undefined && {
			bucket: plan.bucket,
		}),
	}
}

/**
 * The one `WorkersModule.register` config the imported handlers recorded,
 * as `generate` resolves it.
 */
export function registeredConfig(
	configs: readonly InfraConfig[] = infraRegistry,
): InfraConfig {
	if (configs.length === 0) {
		throw new InfraError(
			'No WorkersModule.register({ project }) — every handler imports the workers module, and the project name prefixes every resource',
		)
	}
	const distinct = new Set(
		configs.map((config) =>
			JSON.stringify({
				bucket: config.bucket,
				project: config.project,
				role: config.role,
				vpc: config.vpc,
			}),
		),
	)
	if (distinct.size > 1) {
		throw new InfraError(
			'WorkersModule.register differs between handlers — share one workers module',
			[
				...distinct,
			],
		)
	}
	return configs[0]
}

/**
 * The {@link Architecture} of a built workers app: discovers its compiled
 * handlers (`<appDir>/<outDir>`, as `generate` does — build it first),
 * plans them with the root `package.json`'s domain codes, and maps the plan.
 * Reads no `.env`: the architecture has no environment.
 */
export async function workersArchitecture(input: {
	appDir: string
	/** Injectable for tests; `discoverHandlers` by default. */
	discover?: (appDir: string, outDir: string) => Promise<DiscoveredHandler[]>
	outDir?: string
	/** The monorepo root; found from `appDir` by default. */
	root?: string
	stages?: readonly string[]
	configs?: readonly InfraConfig[]
}): Promise<Architecture> {
	const outDir = input.outDir ?? 'dist'
	const handlers = await (input.discover ?? discoverHandlers)(
		input.appDir,
		outDir,
	)
	const root = input.root ?? findWorkspaceRoot(input.appDir)
	const plan = planInfra({
		config: registeredConfig(input.configs),
		domainCodes: readDomainCodes(root),
		envKeys: [],
		handlers,
	})
	return architectureOf(plan, {
		stages: input.stages,
	})
}

/** Writes an {@link Architecture} as pretty JSON, creating the folder. */
export function writeArchitecture(
	target: string,
	architecture: Architecture,
): void {
	mkdirSync(path.dirname(target), {
		recursive: true,
	})
	writeFileSync(target, `${JSON.stringify(architecture, null, 2)}\n`)
}

/**
 * What the collector of the architecture document hands each library: the
 * app it imported and the monorepo root.
 */
export type ArchitectureContext = {
	appDir?: string
	root?: string
}

/** One entry of a section: plain data, identified by `id`. */
export type ArchitectureItem = {
	id: string
} & Record<string, unknown>

/** One section of the architecture document, as a library describes it. */
export type ArchitectureSection = {
	items: ArchitectureItem[]
	meta?: Record<string, unknown>
	section: string
	source: string
	version: 1
}

/** An event of the `events` section. */
export type EventsArchitectureItem = {
	/** The `@Handler` classes of this process that consume it, sorted. */
	consumers: string[]
	/** The event's name — its EventBridge `DetailType`. */
	id: string
}

/** A handler of the `handlers` section: the {@link ArchitectureHandler}. */
export type HandlersArchitectureItem = ArchitectureHandler

/** The `handlers` section's `meta`: the stack around the handlers. */
export type HandlersArchitectureMeta = Omit<Architecture, 'handlers' | 'schema'>

const SOURCE = '@turystack/nestjs-events'

function relativeTo(appDir: string | undefined, file: string): string {
	if (!appDir || !path.isAbsolute(file)) {
		return file.split(path.sep).join('/')
	}
	return path.relative(appDir, file).split(path.sep).join('/')
}

/** The `@Handler` classes this process imported, as discovery would list them. */
function registeredHandlers(appDir: string | undefined): DiscoveredHandler[] {
	const handlers: DiscoveredHandler[] = [
		...handlerRegistry,
	].map((ctor: HandlerConstructor) => ({
		className: ctor.name,
		file: relativeTo(appDir, handlerFileRegistry.get(ctor) ?? ''),
		metadata: handlerMetadataRegistry.get(ctor)!,
	}))
	// The relay of the outbox is this package's own handler, deployed beside
	// the app's whenever it has a PostgreSQL database — as `generate` does.
	const relay = appDir ? outboxRelayHandler(appDir) : undefined
	if (relay && !handlers.some((h) => h.className === relay.className)) {
		handlers.push(relay)
	}
	return handlers
}

/** The events each registered handler consumes, by event name. */
function consumersByEvent(): {
	allEvents: string[]
	byEvent: Map<string, string[]>
} {
	const byEvent = new Map<string, string[]>()
	const allEvents: string[] = []
	for (const ctor of handlerRegistry) {
		const metadata = handlerMetadataRegistry.get(ctor)
		if (!metadata) {
			continue
		}
		if (metadata.allEvents) {
			allEvents.push(ctor.name)
			continue
		}
		const names = [
			...(metadata.event
				? [
						metadata.event,
					]
				: []),
			...(metadata.events ?? []),
		]
		for (const name of names) {
			const list = byEvent.get(name) ?? []
			list.push(ctor.name)
			byEvent.set(name, list)
		}
	}
	return {
		allEvents: allEvents.sort(),
		byEvent,
	}
}

/**
 * The `events` section: every event `defineEvent` declared in this process
 * and the handlers of this process consuming it. Who publishes an event is
 * the AsyncAPI document's, which the architecture document refers to.
 */
export function describeEventsArchitecture(): ArchitectureSection[] {
	const { allEvents, byEvent } = consumersByEvent()
	const names = new Set([
		...recordedEvents().map((record) => record.name),
		...byEvent.keys(),
	])
	const items: EventsArchitectureItem[] = [
		...names,
	]
		.sort((a, b) => a.localeCompare(b))
		.map((name) => ({
			consumers: [
				...new Set(byEvent.get(name) ?? []),
			].sort(),
			id: name,
		}))
	if (items.length === 0) {
		return []
	}
	return [
		{
			items,
			section: 'events',
			source: SOURCE,
			version: 1,
			...(allEvents.length > 0 && {
				meta: {
					allEventsHandlers: allEvents,
				},
			}),
		},
	]
}

/**
 * The `handlers` section: the workers stack of the `@Handler` classes this
 * process imported — the same {@link ArchitectureHandler} entries
 * {@link workersArchitecture} reads from `dist/`, planned with the root's
 * domain codes, plus the outbox relay. Empty when no handler was imported.
 *
 * @throws {InfraError} as `generate` does: a handler outside a domain, no
 * `WorkersModule.register`, two handlers with one name.
 */
export function describeHandlersArchitecture(
	context: ArchitectureContext = {},
): ArchitectureSection[] {
	if (handlerRegistry.size === 0) {
		return []
	}
	const plan = planInfra({
		config: registeredConfig(),
		domainCodes: context.root ? readDomainCodes(context.root) : {},
		envKeys: [],
		handlers: registeredHandlers(context.appDir),
	})
	const { handlers, schema: _schema, ...meta } = architectureOf(plan)
	return [
		{
			items: [
				...handlers,
			].sort((a, b) => a.id.localeCompare(b.id)),
			meta,
			section: 'handlers',
			source: SOURCE,
			version: 1,
		},
	]
}

/**
 * This package's sections of the architecture document: `events` and
 * `handlers`. Only what the process imported is there — an event or a
 * handler no module of the app imports at boot is not.
 */
export function describeArchitecture(
	context: ArchitectureContext = {},
): ArchitectureSection[] {
	return [
		...describeEventsArchitecture(),
		...describeHandlersArchitecture(context),
	]
}

/** Empties the event registry — for tests. Handlers stay: classes are global. */
export function clearArchitecture(): void {
	clearEventArchitecture()
}
