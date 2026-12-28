import {
	emulatorEndpointProblem,
	emulatorStageOf,
} from '@/publisher/publisher.emulator.js'
import type { ParsedRecord } from '@/workers/workers.adapter.interface.js'
import {
	DEFAULT_FUNCTION_TIMEOUT_SECONDS,
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_ENV,
} from '@/workers/workers.deduplication.constants.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'

/**
 * A handler that runs its deliveries without deduplication, and why.
 *
 * Every consumer deduplicates by default: the queue, the bus and the outbox
 * relay all deliver at least once, and a duplicate is the contract
 * (`ARC-IDM-1`). Turning it off is a decision the handler states — the
 * reason is required and kept in the handler's metadata, so a review reads
 * it next to the code it excuses.
 *
 * @example
 * ```ts
 * @Handler('schedule', {
 *   deduplication: {
 *     disabled: 'claims its rows with a lease; a repeated run finds none',
 *   },
 * }, { trigger: { schedule: 'rate(1 minute)' } })
 * ```
 */
export type HandlerDeduplication = {
	/** Why this handler runs every delivery, duplicates included. */
	disabled: string
}

export {
	DEFAULT_FUNCTION_TIMEOUT_SECONDS,
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_ENV,
	IDEMPOTENCY_TABLE_PARTITION_KEY,
	IDEMPOTENCY_TABLE_TTL_ATTRIBUTE,
} from '@/workers/workers.deduplication.constants.js'

/**
 * How long a delivery that ran is remembered: 7 days — past a queue's
 * redeliveries, the outbox relay's resend and a DLQ redrive of the week.
 */
export const DEDUPLICATION_TIME_TO_LIVE_SECONDS = 604_800

/**
 * What the in-flight claim outlives the invocation by. The claim lasts the
 * invocation's remaining time plus this — Lambda kills the invocation at its
 * deadline, and the clocks of two functions differ by milliseconds — so a
 * crashed attempt's key frees a few seconds after its deadline. A redelivery
 * that arrives before that (a stream's prompt retry, an async retry of a
 * long function that crashed early) finds the key in flight and fails; the
 * source retries it later, or parks it in the DLQ once its retries run out.
 */
export const DEDUPLICATION_LEASE_MARGIN_MILLISECONDS = 5000

/** The prefix of every key in the table. */
const DEDUPLICATION_PREFIX = 'workers'

/**
 * Refuses a `deduplication` option that does not say why: off is a
 * decision, and a decision without its reason cannot be reviewed.
 */
export function checkDeduplication(source: string, value: unknown): void {
	if (value === undefined) {
		return
	}
	const reason = (
		value as
			| {
					disabled?: unknown
			  }
			| undefined
	)?.disabled
	const isReason = typeof reason === 'string' && reason.trim().length > 0
	if (!isReason) {
		throw new Error(
			`@Handler('${source}') { deduplication } turns deduplication off only with its reason — { disabled: '<why a duplicate delivery is harmless here>' }`,
		)
	}
}

/** The identifier an event payload carries (`EVT-7`), when it carries one. */
function identifierOf(body: unknown): string | undefined {
	if (!body || typeof body !== 'object') {
		return undefined
	}
	const identifier = (
		body as {
			identifier?: unknown
		}
	).identifier
	if (typeof identifier === 'string' && identifier.length > 0) {
		return identifier
	}
	if (typeof identifier === 'number' && Number.isFinite(identifier)) {
		return String(identifier)
	}
	return undefined
}

/**
 * The key one delivery is deduplicated by, always prefixed with the
 * handler's own name — its function's on Lambda
 * (`<stage>-<project>-<dom>-<handler>-fn`, stable where a bundler may rename
 * the class), its class name elsewhere — so two handlers of one event each
 * run it once:
 *
 * - a published event (`eventbridge`, `eventbridge-sqs`) —
 *   `<Handler>:<event name>:<identifier>`, the identifier the use-case
 *   derived from the fact (`EVT-7`): a redelivery and an outbox resend carry
 *   the same one;
 * - a schedule — `<Handler>:schedule:<execution id>`, which Lambda's own
 *   retries of that run keep;
 * - a stream record — `<Handler>:dynamodb-stream:<table>:<sequence number>`
 *   (`DST-2`);
 * - an `s3` record — `<Handler>:s3:<EventBridge event id>`.
 *
 * A published event without an identifier falls back to the bus's event id
 * — stable across the queue's redeliveries, not across a resend — and
 * `undefined` when there is none: the record then runs undeduplicated.
 */
export function deduplicationKeyOf(input: {
	handler: string
	metadata: HandlerMetadata
	record: ParsedRecord
	source: string
}): string | undefined {
	const { handler, metadata, record, source } = input

	if (source === 'schedule') {
		return record.recordId && `${handler}:schedule:${record.recordId}`
	}
	if (source === 'dynamodb-stream') {
		return (
			record.recordId &&
			`${handler}:dynamodb-stream:${metadata.table?.name ?? ''}:${record.recordId}`
		)
	}
	if (source === 's3') {
		return record.deliveryId && `${handler}:s3:${record.deliveryId}`
	}

	const name = record.eventName ?? metadata.event
	const identifier = identifierOf(record.body)
	if (name && identifier) {
		return `${handler}:${name}:${identifier}`
	}
	const delivery = record.deliveryId ?? record.recordId
	return delivery && `${handler}:${name ?? source}:delivery:${delivery}`
}

/** Número positivo e finito, ou `undefined`. */
function positiveOf(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0
		? value
		: undefined
}

/**
 * Quanto dura a reserva in_flight de uma entrega: o tempo que resta à
 * invocação (`context.getRemainingTimeInMillis()`) mais a margem, nunca além
 * do timeout da função (`FUNCTION_TIMEOUT_SECONDS`, injetado pelo stack).
 *
 * O teto existe porque um runtime pode informar o prazo errado (um emulador
 * sem o deadline da invocação): a reserva de uma tentativa que morreu no
 * timeout ficaria viva além da visibilidade da fila, cada reentrega
 * receberia `in_flight` e a mensagem iria para a DLQ sem rodar. Sem context
 * utilizável, vale o timeout da função — ou o padrão, quando o stack não o
 * injetou.
 */
export function deduplicationLeaseOf(
	context: unknown,
	environment: NodeJS.ProcessEnv = process.env,
): number {
	const remaining = positiveOf(
		(
			context as
				| {
						getRemainingTimeInMillis?: () => number
				  }
				| undefined
		)?.getRemainingTimeInMillis?.(),
	)
	const declaredSeconds = positiveOf(Number(environment[FUNCTION_TIMEOUT_ENV]))
	const timeout =
		declaredSeconds === undefined ? undefined : declaredSeconds * 1_000
	const invocation =
		remaining === undefined
			? (timeout ?? DEFAULT_FUNCTION_TIMEOUT_SECONDS * 1_000)
			: Math.min(remaining, timeout ?? remaining)
	return invocation + DEDUPLICATION_LEASE_MARGIN_MILLISECONDS
}

/** Runs a delivery once per key. */
export type Deduplicator = {
	/**
	 * Runs `operation` unless the key already ran; `false` when it did, so
	 * the record is skipped. A delivery of the same key still in flight
	 * elsewhere throws — the record fails and is retried after it.
	 */
	run(
		key: string,
		operation: () => Promise<void>,
		leaseMilliseconds: number,
	): Promise<boolean>
	/** Where the keys live: `dynamodb <table>` or `memory`. */
	store: string
}

/**
 * What this package uses of `@turystack/nestjs-idempotency`, typed
 * structurally: the library is an optional peer, loaded on a consumer's
 * first boot, and its types never reach this package's declarations.
 */
export type IdempotencyLibrary = {
	createIdempotencyStore(
		options:
			| {
					adapter: 'memory'
			  }
			| {
					adapter: 'dynamodb'
					dynamodb: {
						endpoint?: string
						region?: string
						tableName: string
					}
			  },
	): Promise<unknown>
	IdempotencyService: new (
		store: never,
		options: {
			prefix: string
			timeToLiveSeconds: number
		},
	) => {
		run(
			key: string,
			operation: () => Promise<void>,
			options: {
				lockTimeToLiveMilliseconds: number
				mode: 'skip'
				timeToLiveSeconds: number
				waitTimeout: number
			},
		): Promise<unknown>
	}
}

const MISSING_LIBRARY =
	'[events] every consumer deduplicates its deliveries through @turystack/nestjs-idempotency — add it and @aws-sdk/client-dynamodb to the workers app, or turn deduplication off on the handler with its reason'

/**
 * The deduplication every handler runs through, from the environment:
 *
 * - `IDEMPOTENCY_TABLE_NAME` set (the workers stack injects it on a stage,
 *   and `nestjs-events local` on the emulator) — the DynamoDB table, through
 *   the emulator when `AWS_ENDPOINT_URL` is a local one; a `local-` or `e2e-` table
 *   with no emulator is refused, never looked up on AWS;
 * - unset under a test runner (`VITEST`, `NODE_ENV=test`) — memory;
 * - unset anywhere else — a boot error: a consumer that deduplicates
 *   nothing would run every duplicate in silence.
 */
export async function resolveDeduplicator(
	environment: NodeJS.ProcessEnv = process.env,
	load: () => Promise<IdempotencyLibrary> = () =>
		import('@turystack/nestjs-idempotency/runner') as Promise<never>,
): Promise<Deduplicator> {
	let library: IdempotencyLibrary
	try {
		library = await load()
	} catch (error) {
		throw new Error(MISSING_LIBRARY, {
			cause: error,
		})
	}

	const table = environment[IDEMPOTENCY_TABLE_ENV]
	let store: unknown
	let where: string

	if (table) {
		const endpoint = environment.AWS_ENDPOINT_URL
		const onEmulator =
			endpoint !== undefined &&
			endpoint !== '' &&
			emulatorEndpointProblem(endpoint) === undefined
		if (emulatorStageOf(table) !== undefined && !onEmulator) {
			throw new Error(
				`[events] ${table} is the local emulator's table, but no emulator is set (AWS_ENDPOINT_URL) — never AWS`,
			)
		}
		store = await library.createIdempotencyStore({
			adapter: 'dynamodb',
			dynamodb: {
				tableName: table,
				...(onEmulator && {
					endpoint,
				}),
				...(environment.AWS_REGION && {
					region: environment.AWS_REGION,
				}),
			},
		})
		where = `dynamodb ${table}`
	} else if (environment.VITEST || environment.NODE_ENV === 'test') {
		store = await library.createIdempotencyStore({
			adapter: 'memory',
		})
		where = 'memory'
	} else {
		throw new Error(
			`[events] ${IDEMPOTENCY_TABLE_ENV} is not set — the workers stack injects the stage's idempotency table into every function (nestjs-events deploy, nestjs-events local); without it no delivery would be deduplicated`,
		)
	}

	const service = new library.IdempotencyService(store as never, {
		prefix: DEDUPLICATION_PREFIX,
		timeToLiveSeconds: DEDUPLICATION_TIME_TO_LIVE_SECONDS,
	})

	return {
		async run(key, operation, leaseMilliseconds) {
			let ran = false
			// No payload: the key is the fact, so a redelivery whose payload
			// differs in a field the producer recomputed is still the same fact.
			await service.run(
				key,
				async () => {
					ran = true
					await operation()
				},
				{
					lockTimeToLiveMilliseconds: leaseMilliseconds,
					mode: 'skip',
					timeToLiveSeconds: DEDUPLICATION_TIME_TO_LIVE_SECONDS,
					waitTimeout: 0,
				},
			)
			return ran
		},
		store: where,
	}
}
