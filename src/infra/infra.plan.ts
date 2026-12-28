import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import { streamEnvName } from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'
import {
	DOMAIN_CODES_KEY,
	handlerDomainCode,
	handlerSlug,
	projectNameProblem,
	workersBundleName,
} from '@/infra/infra.names.js'
import type { TableChangeType } from '@/workers/stream/stream.types.js'
import { DEFAULT_FUNCTION_TIMEOUT_SECONDS } from '@/workers/workers.deduplication.constants.js'
import type {
	EventBridgeTrigger,
	FunctionInfra,
	InfraDuration,
	InfraLongDuration,
	InfraSize,
	InfraSourceMap,
	QueueInfra,
	S3EventName,
	S3Trigger,
	ScheduleTrigger,
} from '@/workers/workers.infra.types.js'
import { canonicalSource } from '@/workers/workers.source.js'
import type { InfraConfig } from '@/workers/workers.types.js'
import {
	type HandlerWhere,
	whereDetailPattern,
} from '@/workers/workers.where.js'

/** Function settings after defaults, ready to render. */
export type PlannedFunction = {
	architecture: 'arm64' | 'x86_64'
	concurrency?: {
		provisioned?: number
		reserved?: number
	}
	/** SST handler string: entry path without `.js`, then the export name. */
	handler: string
	memory: InfraSize
	timeout: InfraDuration
}

/** Bus rule pattern, in SST's `BusSubscriberArgs.pattern` shape. */
export type PlannedPattern = {
	/**
	 * The content filter of a handler's `where`, under the envelope's path
	 * (`{ json: { data: { <field>: [...] } } }`). Absent without one.
	 */
	detail?: Record<string, unknown>
	/** Absent on an `{ allEvents }` handler: the rule matches by `source` alone. */
	detailType?: string[]
	source?: string[]
}

/** A handler's own queue after defaults. */
export type PlannedQueue = {
	batchSize: number
	batchWindow?: InfraDuration
	maxConcurrency?: number
	maxReceive: number
	visibilityTimeout: InfraLongDuration
	/**
	 * Presente quando o handler declarou `queue.visibilityTimeout`: o emulador
	 * local respeita o valor declarado em vez de encurtar a visibilidade.
	 */
	visibilityTimeoutDeclared?: true
}

type PlannedBase = {
	/**
	 * The 3-letter code of the handler's domain, from the folder its entry
	 * sits in: `domains/<domain>/` → the code the root `package.json`
	 * declares (`turystack.domainCodes`), `notifications/` → `ntf`,
	 * `database-translation/` → `trl`.
	 */
	domain: string
	/** Logical SST id — the `@Handler` class name. */
	id: string
	function: PlannedFunction
	/**
	 * The handler's name: the class name in kebab-case without `Handler`.
	 * Its resources are `<stage>-<project>-<domain>-<slug>-<type>`
	 * (`workersBundleName`).
	 */
	slug: string
}

/** A resolved handler: every default applied, every rule checked. */
export type PlannedHandler =
	| (PlannedBase & {
			kind: 'eventbridge'
			pattern: PlannedPattern
			/** The handler's `where` as declared — `pattern.detail` is its rule spelling. */
			where?: HandlerWhere
	  })
	| (PlannedBase & {
			kind: 'eventbridge-sqs'
			pattern: PlannedPattern
			queue: PlannedQueue
			/** The handler's `where` as declared — `pattern.detail` is its rule spelling. */
			where?: HandlerWhere
	  })
	| (PlannedBase & {
			kind: 's3'
			/** S3 `detail-type`s, e.g. `['Object Created']`. */
			events: S3EventName[]
			/** Key prefix inside the project bucket. */
			path: string
			queue: PlannedQueue
			suffix?: string
	  })
	| (PlannedBase & {
			kind: 'schedule'
			payload: unknown
			schedule: ScheduleTrigger['schedule']
			timezone?: string
	  })
	| (PlannedBase & {
			kind: 'dynamodb-stream'
			/** Records per invocation. */
			batchSize: number
			/** Writes that invoke the function, in `created, updated, deleted` order. */
			changes: TableChangeType[]
			/** SSM key holding the stream ARN, `STREAM_<TABLE>`. */
			stream: string
			/** The table's logical name. */
			table: string
	  })

/** Everything the renderer needs — the deterministic "state" of the stack. */
export type InfraPlan = {
	/** The project bucket's short name, when the app has one. */
	bucket?: string
	/** The keys every function reads, their values in SSM. */
	envKeys: string[]
	/**
	 * Optional peers of the app's dependencies that nothing installed
	 * (`nodemailer` beside an SES-only `@turystack/nestjs-notifications`), kept out of
	 * every bundle: esbuild fails on an import it cannot resolve, even one
	 * reached only when the feature is configured. Absent when there is none.
	 */
	externals?: string[]
	handlers: PlannedHandler[]
	/** The {@link InfraPlan.envKeys} the functions boot without: SSM may not hold them. */
	optionalKeys?: string[]
	/** Project name; `<stage>-<project>` prefixes every resource. */
	project: string
	/**
	 * Every function runs as `@turystack/infra`'s role, SSM `WORKERS_ROLE_ARN`
	 * (outside `sst dev`); otherwise the stack creates the one role itself.
	 */
	role: boolean
	/**
	 * The {@link InfraPlan.envKeys} that are secrets: never in a function's
	 * environment, read from SSM on its cold start.
	 */
	secretKeys: string[]
	/** Every function joins the VPC in SSM `WORKERS_VPC_SUBNETS` / `_SECURITY_GROUPS`. */
	vpc: boolean
}

export const FUNCTION_DEFAULTS = {
	architecture: 'arm64',
	memory: '512 MB',
	timeout: `${DEFAULT_FUNCTION_TIMEOUT_SECONDS} seconds`,
} as const satisfies Required<Omit<FunctionInfra, 'concurrency'>>

export const QUEUE_DEFAULTS = {
	batchSize: 10,
	maxReceive: 3,
	/** AWS recommends a visibility timeout of 6× the function timeout. */
	visibilityFactor: 6,
} as const

/**
 * The one stream configuration — AWS's recommended, and the cheapest: the
 * event source mapping reads the shard on shared throughput, at no charge.
 */
export const STREAM_DEFAULTS = {
	batchSize: 100,
	/** Batching window: none, for low latency at no extra cost. */
	batchWindowSeconds: 0,
	/** A record older than an hour goes to the on-failure queue instead. */
	maxRecordAgeSeconds: 3600,
	maxRetries: 3,
	/** One batch per shard at a time: order per key is kept. */
	parallelization: 1,
} as const

/** AWS recommends at most two consumers reading one DynamoDB stream. */
export const STREAM_CONSUMER_LIMIT = 2

/** Every stream change, in the order a plan lists them. */
const STREAM_CHANGES: TableChangeType[] = [
	'created',
	'updated',
	'deleted',
]

const UNIT_SECONDS: Record<string, number> = {
	hour: 3600,
	hours: 3600,
	minute: 60,
	minutes: 60,
	second: 1,
	seconds: 1,
}

/** Seconds in an SST duration string, or `NaN` when it does not parse. */
export function durationSeconds(value: string): number {
	const match = /^(\d+(?:\.\d+)?) (seconds?|minutes?|hours?)$/.exec(value)
	return match ? Number(match[1]) * UNIT_SECONDS[match[2]] : Number.NaN
}

/** Megabytes in an SST size string, or `NaN` when it does not parse. */
function sizeMegabytes(value: string): number {
	const match = /^(\d+(?:\.\d+)?) (MB|GB)$/.exec(value)
	if (!match) {
		return Number.NaN
	}
	return Number(match[1]) * (match[2] === 'GB' ? 1024 : 1)
}

function isInt(value: unknown, min: number, max: number) {
	const isInteger = Number.isInteger(value)
	if (!isInteger) {
		return false
	}
	return (value as number) >= min && (value as number) <= max
}

/** `dist/x.handler.js` → `dist/x.handler.handler` (path without `.js`, then the export). */
export function sstHandlerOf(file: string) {
	return `${file.replace(/\.js$/, '')}.handler`
}

/**
 * Resolves discovered handlers into an {@link InfraPlan}: applies defaults and
 * checks every rule AWS would otherwise reject at deploy time, so a broken
 * setting fails here, with the handler named, before anything is sent.
 */
/**
 * The bucket's name goes into resource names and global DNS: lowercase
 * letters, digits and `-`, starting with a letter.
 */
const RESOURCE_NAME = /^[a-z][a-z0-9-]*$/

export function planInfra(input: {
	/** The project and infra of `WorkersModule.register`. */
	config: InfraConfig
	/**
	 * The domain codes the root `package.json` declares
	 * (`turystack.domainCodes`, `readDomainCodes`): a handler under
	 * `domains/<domain>/` is named by its domain's.
	 */
	domainCodes?: Readonly<Record<string, string>>
	envKeys: string[]
	/** Packages every bundle keeps external — {@link InfraPlan.externals}. */
	externals?: string[]
	handlers: DiscoveredHandler[]
	/** Which `envKeys` the functions boot without; none, unless told. */
	isOptional?: (key: string) => boolean
	/** Which `envKeys` are secrets (`loadSecretRule`); every one, unless told. */
	isSecret?: (key: string) => boolean
}): InfraPlan {
	const problems: string[] = []
	const project = input.config.project
	const projectProblem =
		typeof project === 'string'
			? projectNameProblem(project)
			: `Project "${project}" must be a string`
	if (projectProblem) {
		problems.push(`WorkersModule.register project: ${projectProblem}`)
	}
	if (input.config.bucket !== undefined) {
		const bucket = input.config.bucket
		const isValidBucket =
			typeof bucket === 'string' && RESOURCE_NAME.test(bucket)
		if (!isValidBucket) {
			problems.push(
				`WorkersModule.register infra.bucket "${bucket}" must be lowercase letters, digits and -, starting with a letter`,
			)
		}
	}
	const seen = new Map<string, string>()
	const slugs = new Map<string, string>()
	const handlers: PlannedHandler[] = []

	for (const discovered of input.handlers) {
		const { className, file, metadata } = discovered
		const at = `${className} (${file})`
		const before = problems.length

		if (!className) {
			problems.push(
				`${at}: anonymous @Handler class — its name is the SST resource id`,
			)
			continue
		}
		const isValidClassName = /^[A-Za-z][A-Za-z0-9_]*$/.test(className)
		if (!isValidClassName) {
			problems.push(
				`${at}: class name "${className}" names the function and queues — letters, digits and _ only`,
			)
			continue
		}

		const previous = seen.get(className)
		if (previous) {
			problems.push(
				`${at}: class name already used by ${previous} — it is the SST resource id, rename one`,
			)
		}
		seen.set(className, file)
		const slug = handlerSlug(className)
		const domain = handlerDomainCode(file, input.domainCodes ?? {})
		if (domain === undefined) {
			problems.push(
				`${at}: no domain code — a handler sits in domains/<domain>/ with the domain's code declared in the root package.json (turystack.${DOMAIN_CODES_KEY}), or is a library consumer (notifications/, database-translation/)`,
			)
			continue
		}
		const name = workersBundleName(domain, slug)
		const sameName = slugs.get(name)
		if (sameName && sameName !== className) {
			problems.push(
				`${at}: names its resources "${name}", as ${sameName} does — rename one`,
			)
		}
		slugs.set(name, className)

		// `@Handler` stores the lowercase name; a registry filled by an older
		// copy of the package may still hold a deprecated uppercase one
		const source = canonicalSource(metadata.source)

		if (
			source !== 'dynamodb-stream' &&
			source !== 'eventbridge' &&
			source !== 'eventbridge-sqs' &&
			source !== 's3' &&
			source !== 'schedule'
		) {
			problems.push(
				`${at}: @Handler('${metadata.source}') has no generated infrastructure — workers deploys dynamodb-stream, eventbridge, eventbridge-sqs, s3 and schedule`,
			)
			continue
		}

		const infra = metadata.infra as
			| InfraSourceMap[keyof InfraSourceMap]
			| undefined

		const plannedFunction = planFunction(at, file, infra?.function, problems)

		if (source === 'dynamodb-stream') {
			const stream = planStream(
				at,
				metadata.table?.name,
				infra as InfraSourceMap['dynamodb-stream'] | undefined,
				problems,
			)
			if (problems.length === before) {
				handlers.push({
					domain,
					function: plannedFunction,
					id: className,
					kind: 'dynamodb-stream',
					slug,
					...stream,
				})
			}
			continue
		}

		if (source === 'schedule') {
			const trigger = (infra as InfraSourceMap['schedule'] | undefined)
				?.trigger as ScheduleTrigger | undefined
			if (!trigger) {
				problems.push(
					`${at}: schedule needs the third @Handler argument — \`{ trigger: { schedule } }\``,
				)
				continue
			}
			checkSchedule(at, trigger, problems)
			if (problems.length === before) {
				handlers.push({
					domain,
					function: plannedFunction,
					id: className,
					kind: 'schedule',
					payload: trigger.payload === undefined ? {} : trigger.payload,
					schedule: trigger.schedule,
					slug,
					...(trigger.timezone && {
						timezone: trigger.timezone,
					}),
				})
			}
			continue
		}

		if (source === 's3') {
			const s3 = infra as InfraSourceMap['s3'] | undefined
			const trigger = planS3Trigger(at, s3?.trigger, problems)
			if (input.config.bucket === undefined) {
				problems.push(
					`${at}: s3 handlers listen to the project bucket — set WorkersModule.register infra.bucket`,
				)
			}
			const queue = planQueue(at, s3?.queue, plannedFunction, problems)
			if (problems.length === before) {
				handlers.push({
					domain,
					function: plannedFunction,
					id: className,
					kind: 's3',
					queue,
					slug,
					...trigger,
				})
			}
			continue
		}

		const trigger = (infra as InfraSourceMap['eventbridge'] | undefined)
			?.trigger as EventBridgeTrigger | undefined
		const pattern = metadata.allEvents
			? planAllEventsPattern(at, input.config.project, trigger, problems)
			: planPattern(
					at,
					metadata.events ??
						(metadata.event
							? [
									metadata.event,
								]
							: []),
					trigger,
					problems,
					metadata.where,
				)
		const where = metadata.allEvents
			? undefined
			: metadata.where && {
					where: metadata.where,
				}

		if (source === 'eventbridge') {
			if (problems.length === before) {
				handlers.push({
					domain,
					function: plannedFunction,
					id: className,
					kind: 'eventbridge',
					pattern,
					slug,
					...where,
				})
			}
			continue
		}

		const queue = planQueue(
			at,
			(infra as InfraSourceMap['eventbridge-sqs'] | undefined)?.queue,
			plannedFunction,
			problems,
		)
		if (problems.length === before) {
			handlers.push({
				domain,
				function: plannedFunction,
				id: className,
				kind: 'eventbridge-sqs',
				pattern,
				queue,
				slug,
				...where,
			})
		}
	}

	problems.push(...streamConsumerProblems(handlers))

	if (problems.length > 0) {
		throw new InfraError('Invalid @Handler infrastructure', problems)
	}

	return {
		...(input.config.bucket !== undefined && {
			bucket: input.config.bucket,
		}),
		envKeys: input.envKeys,
		...((input.externals?.length ?? 0) > 0 && {
			externals: [
				...new Set(input.externals ?? []),
			].sort(),
		}),
		handlers: handlers.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
		...(input.isOptional && {
			optionalKeys: input.envKeys.filter(input.isOptional),
		}),
		project: input.config.project,
		role: input.config.role === true,
		secretKeys: input.envKeys.filter(input.isSecret ?? (() => true)),
		vpc: input.config.vpc === true,
	}
}

/** A table name that spells an SSM key and a resource id: letters, digits, `_` and `-`. */
const TABLE_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/

function planStream(
	at: string,
	table: string | undefined,
	infra: InfraSourceMap['dynamodb-stream'] | undefined,
	problems: string[],
): {
	batchSize: number
	changes: TableChangeType[]
	stream: string
	table: string
} {
	let isValidTable = false
	if (typeof table === 'string') {
		isValidTable = TABLE_NAME.test(table)
	}
	if (!isValidTable) {
		problems.push(
			`${at}: table name "${table}" must be letters, digits, _ and -, starting with a letter — it spells the SSM key STREAM_<TABLE>`,
		)
	}
	const batchSize = infra?.batchSize ?? STREAM_DEFAULTS.batchSize
	const isValidBatchSize = isInt(batchSize, 1, 10000)
	if (!isValidBatchSize) {
		problems.push(`${at}: batchSize must be an integer 1–10000`)
	}
	const changes = infra?.changes ?? STREAM_CHANGES
	const changesIsArray = Array.isArray(changes)
	let isValidChanges = false
	if (changesIsArray && changes.length > 0) {
		isValidChanges = changes.every((change) => STREAM_CHANGES.includes(change))
	}
	if (!isValidChanges) {
		problems.push(
			`${at}: changes must hold 'created', 'updated' and/or 'deleted'`,
		)
	}
	const name = typeof table === 'string' ? table : ''
	return {
		batchSize,
		changes: STREAM_CHANGES.filter((change) => {
			if (!changesIsArray) {
				return false
			}
			return changes.includes(change)
		}),
		stream: streamEnvName(name),
		table: name,
	}
}

/**
 * One table's stream read by more consumers than AWS recommends throttles
 * them all. Grouped by the SSM key, so two spellings of one table
 * (`order_item`, `orderItem`) count together.
 */
function streamConsumerProblems(handlers: PlannedHandler[]): string[] {
	const byStream = new Map<string, string[]>()
	for (const handler of handlers) {
		if (handler.kind === 'dynamodb-stream') {
			byStream.set(handler.stream, [
				...(byStream.get(handler.stream) ?? []),
				handler.id,
			])
		}
	}
	return [
		...byStream,
	]
		.filter(([, ids]) => ids.length > STREAM_CONSUMER_LIMIT)
		.map(
			([stream, ids]) =>
				`${stream}: ${ids.length} dynamodb-stream handlers (${ids.sort().join(', ')}) — AWS recommends at most ${STREAM_CONSUMER_LIMIT} consumers per stream. Keep one relay handler that republishes each change to EventBridge — PublisherService.publish inside IdempotencyService.run(change.sequence, …) — and move the others to eventbridge handlers of that event`,
		)
}

function planS3Trigger(
	at: string,
	trigger: S3Trigger | undefined,
	problems: string[],
): {
	events: S3EventName[]
	path: string
	suffix?: string
} {
	if (!trigger) {
		problems.push(
			`${at}: s3 needs the third @Handler argument — \`{ trigger: { path } }\``,
		)
		return {
			events: [],
			path: '',
		}
	}
	const { path, suffix } = trigger
	let isValidPath = false
	if (typeof path === 'string' && path) {
		const startsWithSlash = path.startsWith('/')
		isValidPath = !startsWithSlash
	}
	if (!isValidPath) {
		problems.push(
			`${at}: trigger.path "${path}" must be a key prefix like 'avatars/' — not empty, no leading /`,
		)
	}
	if (suffix !== undefined && (typeof suffix !== 'string' || !suffix)) {
		problems.push(`${at}: trigger.suffix must be a non-empty string`)
	}
	const events = trigger.events ?? [
		'Object Created',
	]
	let isValidEvents = false
	if (events.length > 0) {
		isValidEvents = events.every(
			(event) => event === 'Object Created' || event === 'Object Deleted',
		)
	}
	if (!isValidEvents) {
		problems.push(
			`${at}: trigger.events must hold 'Object Created' and/or 'Object Deleted'`,
		)
	}
	return {
		events: [
			...new Set(events),
		].sort(),
		path,
		...(suffix !== undefined && {
			suffix,
		}),
	}
}

function planFunction(
	at: string,
	file: string,
	functionInfra: FunctionInfra | undefined,
	problems: string[],
): PlannedFunction {
	const memory = functionInfra?.memory ?? FUNCTION_DEFAULTS.memory
	const timeout = functionInfra?.timeout ?? FUNCTION_DEFAULTS.timeout
	const megabytes = sizeMegabytes(memory)
	const seconds = durationSeconds(timeout)

	const megabytesIsInteger = Number.isInteger(megabytes)
	if (!(megabytesIsInteger && megabytes >= 128 && megabytes <= 10240)) {
		problems.push(
			`${at}: function.memory "${memory}" must be a whole number of MB, 128 MB–10240 MB`,
		)
	}
	const secondsIsInteger = Number.isInteger(seconds)
	if (!(secondsIsInteger && seconds >= 1 && seconds <= 900)) {
		problems.push(
			`${at}: function.timeout "${timeout}" must be whole seconds, 1 second–15 minutes`,
		)
	}

	const concurrency = functionInfra?.concurrency
	if (concurrency?.reserved !== undefined) {
		const isValidReserved = isInt(concurrency.reserved, 0, 100000)
		if (!isValidReserved) {
			problems.push(
				`${at}: function.concurrency.reserved must be a non-negative integer`,
			)
		}
	}
	if (concurrency?.provisioned !== undefined) {
		const isValidProvisioned = isInt(concurrency.provisioned, 0, 100000)
		if (!isValidProvisioned) {
			problems.push(
				`${at}: function.concurrency.provisioned must be a non-negative integer`,
			)
		}
	}
	if (
		concurrency?.reserved !== undefined &&
		concurrency.provisioned !== undefined &&
		concurrency.provisioned > concurrency.reserved
	) {
		problems.push(
			`${at}: function.concurrency.provisioned (${concurrency.provisioned}) exceeds reserved (${concurrency.reserved})`,
		)
	}

	return {
		architecture: functionInfra?.architecture ?? FUNCTION_DEFAULTS.architecture,
		...(concurrency && {
			concurrency,
		}),
		handler: sstHandlerOf(file),
		memory,
		timeout,
	}
}

/**
 * The rule of an `{ allEvents }` handler: every event of the project's bus,
 * matched by `source` alone — `trigger.sources`, else the project (the
 * publisher's default `source`). EventBridge refuses an empty pattern, and a
 * rule with no `source` would also take what another publisher puts on the bus.
 */
function planAllEventsPattern(
	at: string,
	project: string,
	trigger: EventBridgeTrigger | undefined,
	problems: string[],
): PlannedPattern {
	const sources = trigger?.sources
	if (sources) {
		checkSources(at, sources, problems)
	}
	return {
		source: [
			...new Set(
				sources ?? [
					project,
				],
			),
		].sort(),
	}
}

function checkSources(
	at: string,
	sources: readonly unknown[],
	problems: string[],
): void {
	let isValidSources = false
	if (sources.length > 0) {
		isValidSources = sources.every(
			(source) => typeof source === 'string' && source !== '',
		)
	}
	if (!isValidSources) {
		problems.push(
			`${at}: trigger.sources must hold at least one non-empty string — EventBridge rejects an empty pattern list`,
		)
	}
}

function planPattern(
	at: string,
	events: readonly string[],
	trigger: EventBridgeTrigger | undefined,
	problems: string[],
	where?: HandlerWhere,
): PlannedPattern {
	if (events.length === 0) {
		problems.push(
			`${at}: no { event } or { events } — the events from defineEvent name the bus rule`,
		)
	}
	const sources = trigger?.sources
	if (sources) {
		checkSources(at, sources, problems)
	}

	return {
		// the payload filter rides in the same rule, under the envelope's path
		...(where && {
			detail: whereDetailPattern(where),
		}),
		// one rule lists every detail-type: one queue, one function
		detailType: [
			...new Set(events),
		].sort(),
		...(sources && {
			source: [
				...new Set(sources),
			].sort(),
		}),
	}
}

function planQueue(
	at: string,
	queue: QueueInfra | undefined,
	plannedFunction: PlannedFunction,
	problems: string[],
) {
	const batchSize = queue?.batchSize ?? QUEUE_DEFAULTS.batchSize
	const maxReceive = queue?.maxReceive ?? QUEUE_DEFAULTS.maxReceive
	const timeoutSeconds = durationSeconds(plannedFunction.timeout)
	const visibilityTimeout: InfraLongDuration =
		queue?.visibilityTimeout ??
		`${Math.min(timeoutSeconds * QUEUE_DEFAULTS.visibilityFactor, 43200)} seconds`
	const windowSeconds = queue?.batchWindow
		? durationSeconds(queue.batchWindow)
		: 0
	const visibilitySeconds = durationSeconds(visibilityTimeout)
	// an invalid function.timeout is already reported; a visibility derived
	// from it would only add a second error about a value nobody set
	const timeoutValid = Number.isFinite(timeoutSeconds)

	const isValidBatchSize = isInt(batchSize, 1, 10000)
	if (!isValidBatchSize) {
		problems.push(`${at}: queue.batchSize must be an integer 1–10000`)
	}
	if (!(windowSeconds >= 0 && windowSeconds <= 300)) {
		problems.push(
			`${at}: queue.batchWindow "${queue?.batchWindow}" must be 0 seconds–5 minutes`,
		)
	}
	if (batchSize > 10 && windowSeconds < 1) {
		problems.push(
			`${at}: queue.batchSize above 10 needs queue.batchWindow of at least 1 second (AWS rule)`,
		)
	}
	const isValidMaxReceive = isInt(maxReceive, 1, 1000)
	if (!isValidMaxReceive) {
		problems.push(`${at}: queue.maxReceive must be an integer 1–1000`)
	}
	if (timeoutValid || queue?.visibilityTimeout !== undefined) {
		if (!(visibilitySeconds >= 0 && visibilitySeconds <= 43200)) {
			problems.push(
				`${at}: queue.visibilityTimeout "${visibilityTimeout}" must be 0 seconds–12 hours`,
			)
		} else if (visibilitySeconds < timeoutSeconds) {
			problems.push(
				`${at}: queue.visibilityTimeout "${visibilityTimeout}" is shorter than function.timeout "${plannedFunction.timeout}" — AWS rejects the subscription`,
			)
		}
	}

	const maxConcurrency = queue?.maxConcurrency
	if (maxConcurrency !== undefined) {
		const isValidMaxConcurrency = isInt(maxConcurrency, 2, 1000)
		if (!isValidMaxConcurrency) {
			problems.push(`${at}: queue.maxConcurrency must be an integer 2–1000`)
		}
		const reserved = plannedFunction.concurrency?.reserved
		if (reserved !== undefined && reserved < maxConcurrency) {
			problems.push(
				`${at}: function.concurrency.reserved (${reserved}) is below queue.maxConcurrency (${maxConcurrency}) — Lambda throttles and SQS bounces messages back to the queue`,
			)
		}
	}

	return {
		batchSize,
		...(queue?.batchWindow && {
			batchWindow: queue.batchWindow,
		}),
		...(maxConcurrency !== undefined && {
			maxConcurrency,
		}),
		maxReceive,
		visibilityTimeout,
		...(queue?.visibilityTimeout !== undefined && {
			visibilityTimeoutDeclared: true as const,
		}),
	}
}

function checkSchedule(
	at: string,
	trigger: ScheduleTrigger,
	problems: string[],
) {
	const isScheduleExpression = /^(rate|cron)\(.+\)$/.test(
		trigger.schedule ?? '',
	)
	if (!isScheduleExpression) {
		problems.push(
			`${at}: trigger.schedule "${trigger.schedule}" must be rate(...) or cron(...)`,
		)
	}

	if (trigger.timezone !== undefined) {
		const isKnownTimezone = isTimezone(trigger.timezone)
		if (!isKnownTimezone) {
			problems.push(
				`${at}: trigger.timezone "${trigger.timezone}" is not an IANA timezone`,
			)
		}
	}

	if (trigger.payload !== undefined) {
		const isPayloadPlainJson = isPlainJson(trigger.payload)
		if (!isPayloadPlainJson) {
			problems.push(
				`${at}: trigger.payload must be plain JSON — it is stored in the schedule`,
			)
		}
	}
}

/** Whether the runtime knows `zone` as an IANA timezone. */
function isTimezone(zone: string): boolean {
	try {
		new Intl.DateTimeFormat('en-US', {
			timeZone: zone,
		})
		return true
	} catch {
		return false
	}
}

/** Strings, finite numbers, booleans, null, arrays and plain objects only. */
function isPlainJson(value: unknown): boolean {
	if (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'boolean'
	) {
		return true
	}
	if (typeof value === 'number') {
		return Number.isFinite(value)
	}
	const isArray = Array.isArray(value)
	if (isArray) {
		// Array.from turns holes into undefined, which is then rejected
		return Array.from(value).every(isPlainJson)
	}
	if (typeof value === 'object') {
		const isPlainObject = Object.getPrototypeOf(value) === Object.prototype
		if (isPlainObject) {
			return Object.values(value).every(isPlainJson)
		}
	}
	return false
}
