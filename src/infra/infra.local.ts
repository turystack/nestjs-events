import { readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'

import {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	ENV_SIZE_LIMIT,
	envSize,
	oversizedParameters,
	PARAMETER_SIZE_LIMIT,
	partitionEnvKeys,
	secretsEnvironment,
	ssmPrefix,
} from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'
import {
	busName,
	type HandlerResourceType,
	handlerNameOf,
	idempotencyTableName,
	workersBundleName,
	workersResourceName,
	workersRoleName,
} from '@/infra/infra.names.js'
import {
	durationSeconds,
	type InfraPlan,
	type PlannedHandler,
	type PlannedQueue,
} from '@/infra/infra.plan.js'
import { WORKERS_TRUSTED_SERVICES } from '@/infra/infra.render.js'
import {
	EMULATOR_CREDENTIALS,
	type EmulatorAddresses,
	isEmulatorHost,
} from '@/publisher/publisher.emulator.js'
import { scheduledEventOf } from '@/workers/aws/aws.envelope.js'
import {
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_ENV,
	IDEMPOTENCY_TABLE_PARTITION_KEY,
	IDEMPOTENCY_TABLE_TTL_ATTRIBUTE,
} from '@/workers/workers.deduplication.constants.js'

/**
 * `nestjs-events local`: the stack `deploy` creates, created instead on a
 * local AWS emulator (Floci, LocalStack) — the same names, the same queues,
 * rules, schedules and functions, the same bundles. Never AWS: every call
 * goes to the endpoint {@link localTarget} accepted, signed with the
 * emulator's fixed `test` keys, never the machine's credentials.
 */

/** The only credentials `local` signs with — an emulator's, never an account's. */
export const LOCAL_CREDENTIALS = EMULATOR_CREDENTIALS

/**
 * The runtime the deployed functions get: SST's default for `nodejs`, which
 * the plan does not override.
 */
export const LOCAL_RUNTIME = 'nodejs24.x'

/** Where `local` provisions: the emulator's endpoint and the region it answers for. */
export type LocalTarget = {
	endpoint: string
	region: string
	/**
	 * What a docker service name resolved to when it was checked: the
	 * clients connect to these only (`emulatorRequestHandler`), never asking
	 * DNS again. Unset for a loopback literal or `localhost`.
	 */
	addresses?: EmulatorAddresses
}

/**
 * The endpoint `local` may talk to, from the environment, or an
 * {@link InfraError} saying why it refuses. All of these must hold:
 *
 * - `AWS_ENDPOINT_URL` is set, `http(s)`, and its host is this machine
 *   (`127.0.0.1`, `localhost`, `::1`) or a docker service name (one label);
 * - `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` are the emulator's
 *   `test` / `test`;
 * - no `AWS_PROFILE`, `AWS_DEFAULT_PROFILE` or `AWS_SESSION_TOKEN` — a
 *   profile or a session is an account's.
 */
export function localTarget(env: NodeJS.ProcessEnv): LocalTarget {
	const endpoint = env.AWS_ENDPOINT_URL
	if (!endpoint) {
		throw new InfraError(
			'local needs AWS_ENDPOINT_URL — the local emulator, e.g. http://127.0.0.1:4566 (it never provisions on AWS)',
		)
	}
	let url: URL
	try {
		url = new URL(endpoint)
	} catch {
		throw new InfraError(`AWS_ENDPOINT_URL "${endpoint}" is not a URL`)
	}
	const isHttp = url.protocol === 'http:' || url.protocol === 'https:'
	if (!isHttp) {
		throw new InfraError(
			`AWS_ENDPOINT_URL "${endpoint}" must be http(s)://<local host>:<port>`,
		)
	}
	const host = url.hostname.toLowerCase()
	if (!isEmulatorHost(host)) {
		throw new InfraError(
			`AWS_ENDPOINT_URL host "${host}" is not local — local only provisions on 127.0.0.1, localhost or a docker service name (no dot)`,
		)
	}
	const usesLocalKeys =
		env.AWS_ACCESS_KEY_ID === LOCAL_CREDENTIALS.accessKeyId &&
		env.AWS_SECRET_ACCESS_KEY === LOCAL_CREDENTIALS.secretAccessKey
	if (!usesLocalKeys) {
		throw new InfraError(
			'local needs the emulator keys: AWS_ACCESS_KEY_ID=test and AWS_SECRET_ACCESS_KEY=test — other keys may be an account’s',
		)
	}
	const accountSettings = [
		'AWS_PROFILE',
		'AWS_DEFAULT_PROFILE',
		'AWS_SESSION_TOKEN',
	].filter((key) => env[key])
	if (accountSettings.length > 0) {
		throw new InfraError(
			`local refuses ${accountSettings.join(', ')} — unset ${accountSettings.length === 1 ? 'it' : 'them'}: a profile or a session belongs to an account`,
		)
	}
	return {
		endpoint: url.origin,
		region: env.AWS_REGION || env.AWS_DEFAULT_REGION || 'us-east-1',
	}
}

/**
 * The module name of a handler's bundle — `<dom>-<handler>.mjs`, run as
 * `<dom>-<handler>.handler` (`workersBundleName`). Lambda's Node.js runtime
 * cuts the module name at the first dot of the handler string, so it never
 * holds one (`send-email.handler.handler` would load the module
 * `send-email`).
 */
export function localEntryName(handler: PlannedHandler): string {
	return workersBundleName(handler.domain, handler.slug)
}

/** The handler string of a bundle: `<entry>.handler`. */
export function localHandlerString(entry: string): string {
	return `${entry}.handler`
}

/**
 * The compiled file a planned handler bundles from:
 * `dist/x/send-email.handler.handler` → `dist/x/send-email.handler.js`.
 */
export function entryFileOf(handler: PlannedHandler): string {
	return `${handler.function.handler.replace(/\.handler$/, '')}.js`
}

/** The names of one handler's resources, from the deploy's own name functions. */
function nameOf(
	stage: string,
	project: string,
	handler: PlannedHandler,
	type: HandlerResourceType,
) {
	return workersResourceName(
		stage,
		project,
		handler.domain,
		handlerNameOf(handler, type),
		type,
	)
}

/**
 * EventBridge's spelling of a planned pattern (SST's `detail` / `detailType`
 * / `source`) — what SST writes for a deploy, so the emulator's rule filters
 * as the deployed one does.
 */
export function eventPatternOf(pattern: {
	detail?: Record<string, unknown>
	detailType?: string[]
	source?: string[]
}): string {
	return JSON.stringify({
		...(pattern.detail && {
			detail: pattern.detail,
		}),
		...(pattern.detailType && {
			'detail-type': pattern.detailType,
		}),
		...(pattern.source && {
			source: pattern.source,
		}),
	})
}

/**
 * The tag `local` puts on every queue, DLQ and log group it creates, valued
 * `<stage>-<project>` (`local-acme`): the proof a name under the prefix is
 * this project's. The prefix alone is not — the emulator's namespace is
 * shared, and `local-bike-` also starts every name of a project `bike-pro`
 * (`local-bike-pro-…`) or `bike-workers`. Functions and schedules are proved
 * by the project's role instead ({@link pruneLocal}), rules by its bus.
 */
export const LOCAL_OWNER_TAG = 'turystack:local'

/** Lambda's own async retries before an event goes to the failure DLQ, as deployed. */
export const LOCAL_ASYNC_RETRIES = 2

/** Retention of a dead-letter queue, as deployed: 14 days. */
export const LOCAL_DLQ_RETENTION_SECONDS = 1209600

/** One resource `local` creates or updates, in the order it does. */
export type LocalResource =
	| {
			type: 'bus'
			name: string
	  }
	| {
			type: 'role'
			name: string
			trustedServices: readonly string[]
	  }
	| {
			/** The idempotency table every consumer deduplicates through. */
			type: 'table'
			name: string
			partitionKey: string
			ttlAttribute: string
	  }
	| {
			type: 'dlq'
			name: string
			handler: string
	  }
	| {
			type: 'queue'
			name: string
			handler: string
			dlq: string
			maxReceive: number
			visibilityTimeoutSeconds: number
	  }
	| {
			type: 'log-group'
			name: string
			handler: string
	  }
	| {
			type: 'function'
			name: string
			handler: string
			/** Bundle module name: `<entry>.mjs`, handler `<entry>.handler`. */
			entry: string
			/** The compiled file the bundle starts from. */
			entryFile: string
			architecture: 'arm64' | 'x86_64'
			memoryMegabytes: number
			timeoutSeconds: number
			/** Async sources: the DLQ a failed event lands in after the retries. */
			asyncDlq?: string
	  }
	| {
			type: 'rule'
			name: string
			handler: string
			bus: string
			pattern: string
			target:
				| {
						kind: 'queue'
						name: string
				  }
				| {
						kind: 'function'
						name: string
				  }
	  }
	| {
			type: 'mapping'
			/** The function it invokes — mappings have no name of their own. */
			name: string
			handler: string
			queue: string
			batchSize: number
			batchWindowSeconds?: number
			maxConcurrency?: number
	  }
	| {
			type: 'schedule'
			name: string
			handler: string
			expression: string
			timezone?: string
			function: string
			dlq: string
			input: string
	  }

/** What `local` provisions for a plan, and the handlers it leaves to a stage. */
export type LocalPlan = {
	resources: LocalResource[]
	skipped: {
		handler: string
		reason: string
	}[]
}

function megabytesOf(size: string) {
	const match = /^(\d+) (MB|GB)$/.exec(size)
	if (!match) {
		return Number.NaN
	}
	return Number(match[1]) * (match[2] === 'GB' ? 1024 : 1)
}

/**
 * The deploy's stack as a list of resources: the bus, the one role, and per
 * handler what `sst.generated.ts` declares for it, named by the same
 * functions. s3 and dynamodb-stream handlers are left out (no project bucket
 * or table on the emulator), each with the reason.
 */
export function localPlan(plan: InfraPlan, stage: string): LocalPlan {
	const project = plan.project
	const bus = busName(stage, project)
	const resources: LocalResource[] = [
		{
			name: bus,
			type: 'bus',
		},
		{
			name: workersRoleName(stage, project),
			trustedServices: WORKERS_TRUSTED_SERVICES,
			type: 'role',
		},
		{
			name: idempotencyTableName(stage, project),
			partitionKey: IDEMPOTENCY_TABLE_PARTITION_KEY,
			ttlAttribute: IDEMPOTENCY_TABLE_TTL_ATTRIBUTE,
			type: 'table',
		},
	]
	const skipped: LocalPlan['skipped'] = []

	for (const handler of plan.handlers) {
		if (handler.kind === 's3' || handler.kind === 'dynamodb-stream') {
			skipped.push({
				handler: handler.id,
				reason:
					handler.kind === 's3'
						? 's3 — the project bucket is not on the emulator; test it on a stage'
						: 'dynamodb-stream — no table stream on the emulator; test it on a stage',
			})
			continue
		}
		const fn = nameOf(stage, project, handler, 'fn')
		const dlq = nameOf(stage, project, handler, 'dlq')
		const isAsync = handler.kind !== 'eventbridge-sqs'
		const entry = localEntryName(handler)
		resources.push({
			handler: handler.id,
			name: dlq,
			type: 'dlq',
		})
		if (handler.kind === 'eventbridge-sqs') {
			resources.push({
				dlq,
				handler: handler.id,
				maxReceive: handler.queue.maxReceive,
				name: nameOf(stage, project, handler, 'q'),
				type: 'queue',
				visibilityTimeoutSeconds: localVisibilitySeconds(handler),
			})
		}
		resources.push(
			{
				handler: handler.id,
				name: `/aws/lambda/${fn}`,
				type: 'log-group',
			},
			{
				architecture: handler.function.architecture,
				entry,
				entryFile: entryFileOf(handler),
				handler: handler.id,
				memoryMegabytes: megabytesOf(handler.function.memory),
				name: fn,
				timeoutSeconds: durationSeconds(handler.function.timeout),
				type: 'function',
				...(isAsync && {
					asyncDlq: dlq,
				}),
			},
		)
		if (handler.kind === 'schedule') {
			resources.push({
				dlq,
				expression: handler.schedule,
				function: fn,
				handler: handler.id,
				input: JSON.stringify(
					scheduledEventOf({
						id: '<aws.scheduler.execution-id>',
						payload: handler.payload,
						time: '<aws.scheduler.scheduled-time>',
					}),
				),
				name: nameOf(stage, project, handler, 'sch'),
				type: 'schedule',
				...(handler.timezone && {
					timezone: handler.timezone,
				}),
			})
			continue
		}
		const rule = nameOf(stage, project, handler, 'rule')
		const pattern = eventPatternOf(handler.pattern)
		if (handler.kind === 'eventbridge') {
			resources.push({
				bus,
				handler: handler.id,
				name: rule,
				pattern,
				target: {
					kind: 'function',
					name: fn,
				},
				type: 'rule',
			})
			continue
		}
		const queue = nameOf(stage, project, handler, 'q')
		resources.push(
			{
				bus,
				handler: handler.id,
				name: rule,
				pattern,
				target: {
					kind: 'queue',
					name: queue,
				},
				type: 'rule',
			},
			{
				batchSize: handler.queue.batchSize,
				handler: handler.id,
				name: fn,
				queue,
				type: 'mapping',
				...(handler.queue.batchWindow && {
					batchWindowSeconds: durationSeconds(handler.queue.batchWindow),
				}),
				...(handler.queue.maxConcurrency !== undefined && {
					maxConcurrency: handler.queue.maxConcurrency,
				}),
			},
		)
	}

	return {
		resources,
		skipped,
	}
}

/** Margem da visibilidade local sobre o timeout da função. */
export const LOCAL_VISIBILITY_MARGIN_SECONDS = 10

/**
 * A visibilidade da fila no emulador: o timeout da função mais a margem, não
 * os 6× de um stage. No Floci, um lote que falhou ou estourou o timeout só
 * volta depois da visibilidade, e 6× de 90 s são 9 minutos parados no meio de
 * um e2e; a entrega dupla que uma visibilidade curta permite a deduplicação
 * cobre. A visibilidade que o handler declarou é respeitada como está.
 */
export function localVisibilitySeconds(handler: {
	function: Pick<PlannedHandler['function'], 'timeout'>
	queue: Pick<PlannedQueue, 'visibilityTimeout' | 'visibilityTimeoutDeclared'>
}): number {
	if (handler.queue.visibilityTimeoutDeclared) {
		return durationSeconds(handler.queue.visibilityTimeout)
	}
	return (
		durationSeconds(handler.function.timeout) + LOCAL_VISIBILITY_MARGIN_SECONDS
	)
}

/**
 * Every function's values on the emulator: the env files merged in
 * order (a later file wins), minus what the deploy never hands a function —
 * Lambda's reserved keys, every `AWS_*` key, the role/VPC keys — plus the
 * bus name, which is the stack's (`EVENT_BUS_NAME`). Only the plan's keys
 * reach a function, as on a stage: `undeclared` names the others, which the
 * workers' config schema does not declare. The secrets come apart,
 * for the emulator's SSM; one with no value stays in the environment, empty:
 * SSM holds no empty parameter. `missing` names the
 * plan's keys no file gives a value. Values are never
 * printed.
 */
export function localEnvironment(
	plan: InfraPlan,
	stage: string,
	files: string[],
	isSecret: (key: string) => boolean,
): {
	environment: Record<string, string>
	missing: string[]
	secrets: Record<string, string>
	skipped: string[]
	undeclared: string[]
} {
	const merged: Record<string, string> = {}
	for (const file of files) {
		let content: string
		try {
			content = readFileSync(file, 'utf8')
		} catch {
			throw new InfraError(
				`Cannot read the env file ${file} — pass --env-file <path> for each file the functions read`,
			)
		}
		for (const [key, value] of Object.entries(parseEnv(content))) {
			if (value !== undefined) {
				merged[key] = value
			}
		}
	}
	const keys = partitionEnvKeys(Object.keys(merged), {
		bucket: plan.bucket !== undefined,
	})
	const environment: Record<string, string> = {}
	const secrets: Record<string, string> = {}
	const isDeclared = (key: string) => plan.envKeys.includes(key)
	for (const key of keys.ssm.filter(isDeclared).sort()) {
		const holder = isSecret(key) && merged[key] !== '' ? secrets : environment
		holder[key] = merged[key]
	}
	const oversized = oversizedParameters(secrets)
	if (oversized.length > 0) {
		throw new InfraError(
			`${oversized.length} value(s) over the ${PARAMETER_SIZE_LIMIT} bytes of a standard SSM parameter — a stage would refuse them too`,
			oversized,
		)
	}
	environment[BUS_ENV_KEY] = busName(stage, plan.project)
	environment[IDEMPOTENCY_TABLE_ENV] = idempotencyTableName(stage, plan.project)
	const skipped = [
		...keys.reserved,
		...keys.infra,
		...keys.provided.filter((key) => key === BUCKET_ENV_KEY),
	].sort()
	const missing = plan.envKeys.filter((key) => !(key in merged)).sort()
	const bytes = envSize({
		...environment,
		...secretsEnvironment(
			ssmPrefix(plan.project, stage),
			Object.keys(secrets),
			Object.keys(secrets).join('.'),
		),
	})
	if (bytes > ENV_SIZE_LIMIT) {
		throw new InfraError(
			`The functions' environment is ~${bytes} bytes, over Lambda's ${ENV_SIZE_LIMIT} — a stage would refuse it too`,
			Object.entries(environment)
				.map(([key, value]) => ({
					bytes: Buffer.byteLength(key) + Buffer.byteLength(value),
					key,
				}))
				.sort((a, b) => b.bytes - a.bytes)
				.slice(0, 5)
				.map((entry) => `${entry.key}: ${entry.bytes} bytes`),
		)
	}
	return {
		environment,
		missing,
		secrets,
		skipped,
		undeclared: keys.ssm.filter((key) => !isDeclared(key)).sort(),
	}
}

/** What a value with content prints as: never the value, nor its length. */
export const MASKED_VALUE = '•••• set'

/**
 * The functions' environment as the run prints it: one line per key, its
 * value masked — `•••• set`, or `(empty)` for a key given no value, which a
 * handler that requires it refuses at boot. A developer sees which keys
 * reach the emulator (the AI provider's, say) without a value ever reaching
 * the terminal or a log.
 */
export function maskedEnvironmentLines(
	environment: Record<string, string>,
): string[] {
	const keys = Object.keys(environment).sort()
	const width = Math.max(0, ...keys.map((key) => key.length))
	return keys.map(
		(key) =>
			`  ${key.padEnd(width)}  ${environment[key] === '' ? '(empty)' : MASKED_VALUE}`,
	)
}

/**
 * What happened to one resource in a run. `removed`: no longer in the plan
 * and acting (a rule, mapping, function or schedule). `orphan`: no longer in
 * the plan but holding data or history (a queue, a DLQ, a log group) — kept,
 * as the deployed stack keeps them.
 */
export type LocalAction =
	| 'created'
	| 'updated'
	| 'unchanged'
	| 'removed'
	| 'orphan'

/** A row of the table `local` prints: what exists on the emulator. */
export type LocalRow = {
	type: LocalResource['type'] | 'parameter'
	name: string
	action: LocalAction
	detail: string
}

/** {@link LocalAwsPort.inventory}: names under the prefix and their proof of ownership. */
export type LocalInventory = {
	functions: {
		name: string
		role?: string
	}[]
	logGroups: {
		name: string
		owner?: string
	}[]
	queues: {
		name: string
		owner?: string
	}[]
	rules: string[]
	schedules: {
		name: string
		role?: string
	}[]
}

/**
 * The emulator's side, one idempotent call per resource: each creates what
 * is missing, brings what differs to the plan, and says which it did.
 */
export type LocalAwsPort = {
	identity(): Promise<{
		account: string
		arn: string
	}>
	ensureBus(name: string): Promise<{
		action: LocalAction
		arn: string
	}>
	ensureRole(
		name: string,
		trustedServices: readonly string[],
	): Promise<{
		action: LocalAction
		arn: string
	}>
	/**
	 * An on-demand table keyed by `partitionKey` (a string), with TTL on
	 * `ttlAttribute`, tagged {@link LOCAL_OWNER_TAG}=`owner`. Never deleted:
	 * it holds data.
	 */
	ensureTable(input: {
		name: string
		owner: string
		partitionKey: string
		ttlAttribute: string
	}): Promise<{
		action: LocalAction
		arn: string
	}>
	/**
	 * A SecureString parameter holding `value`; `version` grows each time the
	 * value changes.
	 */
	ensureParameter(
		name: string,
		value: string,
	): Promise<{
		action: LocalAction
		version: number
	}>
	ensureQueue(input: {
		name: string
		attributes: Record<string, string>
		/** {@link LOCAL_OWNER_TAG}'s value: added when the queue lacks it. */
		owner: string
		/** Rule allowed to send to it (the queue policy), by ARN. */
		sender?: string
	}): Promise<{
		action: LocalAction
		arn: string
		url: string
	}>
	/** `owner`: {@link LOCAL_OWNER_TAG}'s value, added when the group lacks it. */
	ensureLogGroup(
		name: string,
		owner: string,
	): Promise<{
		action: LocalAction
	}>
	ensureFunction(input: {
		name: string
		architecture: 'arm64' | 'x86_64'
		environment: Record<string, string>
		handler: string
		memoryMegabytes: number
		role: string
		runtime: string
		timeoutSeconds: number
		zip: Uint8Array
		asyncFailure?: {
			destination: string
			retries: number
		}
	}): Promise<{
		action: LocalAction
		arn: string
	}>
	ensureRule(input: {
		name: string
		bus: string
		pattern: string
		target: {
			arn: string
			id: string
			/** A function target needs the bus's permission to invoke it. */
			isFunction: boolean
		}
	}): Promise<{
		action: LocalAction
		arn: string
	}>
	ensureMapping(input: {
		function: string
		queueArn: string
		batchSize: number
		batchWindowSeconds?: number
		maxConcurrency?: number
	}): Promise<{
		action: LocalAction
		state: string
	}>
	ensureSchedule(input: {
		name: string
		expression: string
		timezone?: string
		functionArn: string
		roleArn: string
		input: string
		dlqArn: string
	}): Promise<{
		action: LocalAction
	}>
	/**
	 * What the emulator holds under `prefix`, by kind, with what proves whose
	 * it is: a function's and a schedule's role ARN, a queue's and a log
	 * group's {@link LOCAL_OWNER_TAG} value. Rules are this bus's only.
	 */
	inventory(input: { bus: string; prefix: string }): Promise<LocalInventory>
	/** Deletes a rule after its targets. */
	removeRule(bus: string, name: string): Promise<void>
	/** Deletes a function after its event source mappings. */
	removeFunction(name: string): Promise<void>
	removeSchedule(name: string): Promise<void>
	/** Replaces a function's code only; `unchanged` when the zip is the same. */
	updateCode(
		name: string,
		zip: Uint8Array,
	): Promise<{
		action: LocalAction
	}>
}

/**
 * Creates or updates every resource of `local`, in order, and returns one
 * row per resource. The secrets go to the emulator's SSM first, and every
 * function gets where they are, as deployed; one that changed changes their
 * versions, so the functions start again and read it. `zips` holds each
 * function's bundle by function name.
 */
export async function provisionLocal(input: {
	environment: Record<string, string>
	/** {@link LOCAL_OWNER_TAG}'s value: `<stage>-<project>`. */
	owner: string
	port: LocalAwsPort
	resources: LocalResource[]
	secrets: {
		/** The SSM path they live under: `/<stage>/<project>`. */
		prefix: string
		values: Record<string, string>
	}
	zips: Map<string, Uint8Array>
}): Promise<LocalRow[]> {
	const { owner, port, resources, secrets, zips } = input
	const rows: LocalRow[] = []
	const versions: number[] = []
	for (const [key, value] of Object.entries(secrets.values)) {
		const name = `${secrets.prefix}/${key}`
		const { action, version } = await port.ensureParameter(name, value)
		versions.push(version)
		rows.push({
			action,
			detail: 'SecureString',
			name,
			type: 'parameter',
		})
	}
	const environment = {
		...input.environment,
		...secretsEnvironment(
			secrets.prefix,
			Object.keys(secrets.values),
			versions.join('.'),
		),
	}
	const queues = new Map<
		string,
		{
			arn: string
			url: string
		}
	>()
	const functions = new Map<string, string>()
	let busArn = ''
	let roleArn = ''

	const queueSenders = new Map<string, string>()
	for (const resource of resources) {
		if (resource.type === 'rule' && resource.target.kind === 'queue') {
			queueSenders.set(resource.target.name, resource.name)
		}
	}

	for (const resource of resources) {
		switch (resource.type) {
			case 'bus': {
				const result = await port.ensureBus(resource.name)
				busArn = result.arn
				rows.push({
					action: result.action,
					detail: result.arn,
					name: resource.name,
					type: 'bus',
				})
				break
			}
			case 'role': {
				const result = await port.ensureRole(
					resource.name,
					resource.trustedServices,
				)
				roleArn = result.arn
				rows.push({
					action: result.action,
					detail: `trusts ${resource.trustedServices.join(', ')}`,
					name: resource.name,
					type: 'role',
				})
				break
			}
			case 'table': {
				const result = await port.ensureTable({
					name: resource.name,
					owner,
					partitionKey: resource.partitionKey,
					ttlAttribute: resource.ttlAttribute,
				})
				rows.push({
					action: result.action,
					detail: `on demand · key ${resource.partitionKey} · TTL ${resource.ttlAttribute}`,
					name: resource.name,
					type: 'table',
				})
				break
			}
			case 'dlq': {
				const result = await port.ensureQueue({
					attributes: {
						MessageRetentionPeriod: String(LOCAL_DLQ_RETENTION_SECONDS),
					},
					name: resource.name,
					owner,
				})
				queues.set(resource.name, result)
				rows.push({
					action: result.action,
					detail: 'retention 14 days',
					name: resource.name,
					type: 'dlq',
				})
				break
			}
			case 'queue': {
				const dlq = queues.get(resource.dlq)
				if (!dlq) {
					throw new InfraError(`${resource.name}: its DLQ was not provisioned`)
				}
				const rule = queueSenders.get(resource.name)
				const result = await port.ensureQueue({
					attributes: {
						RedrivePolicy: JSON.stringify({
							deadLetterTargetArn: dlq.arn,
							maxReceiveCount: resource.maxReceive,
						}),
						VisibilityTimeout: String(resource.visibilityTimeoutSeconds),
					},
					name: resource.name,
					owner,
					...(rule &&
						busArn && {
							sender: ruleArnOf(busArn, rule),
						}),
				})
				queues.set(resource.name, result)
				rows.push({
					action: result.action,
					detail: `visibility ${resource.visibilityTimeoutSeconds}s · DLQ after ${resource.maxReceive}`,
					name: resource.name,
					type: 'queue',
				})
				break
			}
			case 'log-group': {
				const result = await port.ensureLogGroup(resource.name, owner)
				rows.push({
					action: result.action,
					detail: resource.handler,
					name: resource.name,
					type: 'log-group',
				})
				break
			}
			case 'function': {
				const zip = zips.get(resource.name)
				if (!zip) {
					throw new InfraError(`${resource.name}: no bundle was built`)
				}
				const dlq = resource.asyncDlq
					? queues.get(resource.asyncDlq)
					: undefined
				const handler = localHandlerString(resource.entry)
				const result = await port.ensureFunction({
					architecture: resource.architecture,
					// O próprio timeout limita a reserva in_flight das entregas: o Lambda
					// não o expõe, e o emulador pode não informar o prazo no context.
					environment: {
						...environment,
						[FUNCTION_TIMEOUT_ENV]: String(resource.timeoutSeconds),
					},
					handler,
					memoryMegabytes: resource.memoryMegabytes,
					name: resource.name,
					role: roleArn,
					runtime: LOCAL_RUNTIME,
					timeoutSeconds: resource.timeoutSeconds,
					zip,
					...(dlq && {
						asyncFailure: {
							destination: dlq.arn,
							retries: LOCAL_ASYNC_RETRIES,
						},
					}),
				})
				functions.set(resource.name, result.arn)
				rows.push({
					action: result.action,
					detail: `${handler} · ${resource.memoryMegabytes} MB · ${resource.timeoutSeconds}s · ${(zip.byteLength / 1024 / 1024).toFixed(1)} MB zip`,
					name: resource.name,
					type: 'function',
				})
				break
			}
			case 'rule': {
				const targetArn =
					resource.target.kind === 'queue'
						? queues.get(resource.target.name)?.arn
						: functions.get(resource.target.name)
				if (!targetArn) {
					throw new InfraError(
						`${resource.name}: its target ${resource.target.name} was not provisioned`,
					)
				}
				const result = await port.ensureRule({
					bus: resource.bus,
					name: resource.name,
					pattern: resource.pattern,
					target: {
						arn: targetArn,
						id: resource.target.kind,
						isFunction: resource.target.kind === 'function',
					},
				})
				rows.push({
					action: result.action,
					detail: `${resource.pattern} → ${resource.target.name}`,
					name: resource.name,
					type: 'rule',
				})
				break
			}
			case 'mapping': {
				const queue = queues.get(resource.queue)
				if (!queue) {
					throw new InfraError(
						`${resource.name}: its queue ${resource.queue} was not provisioned`,
					)
				}
				const result = await port.ensureMapping({
					batchSize: resource.batchSize,
					function: resource.name,
					queueArn: queue.arn,
					...(resource.batchWindowSeconds !== undefined && {
						batchWindowSeconds: resource.batchWindowSeconds,
					}),
					...(resource.maxConcurrency !== undefined && {
						maxConcurrency: resource.maxConcurrency,
					}),
				})
				rows.push({
					action: result.action,
					detail: `${resource.queue} → fn · batch ${resource.batchSize} · ${result.state}`,
					name: resource.name,
					type: 'mapping',
				})
				break
			}
			case 'schedule': {
				const functionArn = functions.get(resource.function)
				const dlq = queues.get(resource.dlq)
				if (!functionArn || !dlq) {
					throw new InfraError(
						`${resource.name}: its function or DLQ was not provisioned`,
					)
				}
				const result = await port.ensureSchedule({
					dlqArn: dlq.arn,
					expression: resource.expression,
					functionArn,
					input: resource.input,
					name: resource.name,
					roleArn,
					...(resource.timezone && {
						timezone: resource.timezone,
					}),
				})
				rows.push({
					action: result.action,
					detail: `${resource.expression}${resource.timezone ? ` (${resource.timezone})` : ''} → ${resource.function}`,
					name: resource.name,
					type: 'schedule',
				})
				break
			}
		}
	}

	return rows
}

/** Whether `arn` is the role named `name` (`arn:aws:iam::<account>:role/<name>`). */
export function isRoleArnOf(arn: string | undefined, name: string): boolean {
	return arn?.endsWith(`:role/${name}`) === true
}

/**
 * What the emulator holds under `<stage>-<project>-` that the plan no longer
 * has — a renamed or removed handler's — brought in line: rules, functions
 * (with their mappings) and schedules are removed, so nothing still acts on
 * an event; queues, DLQs and log groups are kept and listed as `orphan`.
 *
 * The prefix finds the candidates; ownership is proved per resource, never
 * by the name — the emulator's namespace is shared, and `local-bike-` also
 * starts the names of a project `bike-pro` or `bike-workers`, whatever
 * domain codes either declares:
 *
 * - a rule is this project's when it is on this project's bus;
 * - a function or a schedule, when it runs as this project's role (one role
 *   per `<stage>-<project>`, the one {@link provisionLocal} gave it);
 * - a queue, DLQ or log group, when it carries {@link LOCAL_OWNER_TAG} with
 *   `owner`.
 *
 * Anything else under the prefix is left alone and listed — another
 * project's, or (untagged) a queue or log group a run before the tag left.
 * Never touches a name outside the prefix.
 */
export async function pruneLocal(input: {
	/** {@link LOCAL_OWNER_TAG}'s value: `<stage>-<project>`. */
	owner: string
	port: LocalAwsPort
	prefix: string
	resources: LocalResource[]
}): Promise<LocalRow[]> {
	const { owner, port, prefix, resources } = input
	const bus = resources.find((resource) => resource.type === 'bus')?.name
	const role = resources.find((resource) => resource.type === 'role')?.name
	if (!bus || !role) {
		return []
	}
	const planned = (types: LocalResource['type'][]) =>
		new Set(
			resources
				.filter((resource) => types.includes(resource.type))
				.map((resource) => resource.name),
		)
	const found = await port.inventory({
		bus,
		prefix,
	})
	const runsAsRole = (item: { role?: string }) => isRoleArnOf(item.role, role)
	const tagged = (item: { owner?: string }) => item.owner === owner
	const rows: LocalRow[] = []
	const foreign = (
		type: LocalResource['type'],
		items: {
			name: string
		}[],
		reason: string,
	) => {
		for (const item of items) {
			rows.push({
				action: 'orphan',
				detail: `under the prefix but ${reason} — another project’s? left alone`,
				name: item.name,
				type,
			})
		}
	}
	const under = <
		T extends {
			name: string
		},
	>(
		items: T[],
		bare = false,
	) =>
		items.filter((item) =>
			(bare ? item.name.replace(/^\/aws\/lambda\//, '') : item.name).startsWith(
				prefix,
			),
		)

	const rules = planned([
		'rule',
	])
	for (const name of found.rules
		.filter((name) => name.startsWith(prefix))
		.filter((name) => !rules.has(name))) {
		await port.removeRule(bus, name)
		rows.push({
			action: 'removed',
			detail: 'not in the plan',
			name,
			type: 'rule',
		})
	}
	const schedules = planned([
		'schedule',
	])
	for (const item of under(found.schedules)
		.filter(runsAsRole)
		.filter((item) => !schedules.has(item.name))) {
		await port.removeSchedule(item.name)
		rows.push({
			action: 'removed',
			detail: 'not in the plan',
			name: item.name,
			type: 'schedule',
		})
	}
	const functions = planned([
		'function',
	])
	for (const item of under(found.functions)
		.filter(runsAsRole)
		.filter((item) => !functions.has(item.name))) {
		await port.removeFunction(item.name)
		rows.push({
			action: 'removed',
			detail: 'not in the plan, with its mappings',
			name: item.name,
			type: 'function',
		})
	}
	const queues = planned([
		'queue',
		'dlq',
	])
	for (const item of under(found.queues)
		.filter(tagged)
		.filter((item) => !queues.has(item.name))) {
		rows.push({
			action: 'orphan',
			detail: 'not in the plan — kept with its messages',
			name: item.name,
			type: item.name.endsWith('-dlq') ? 'dlq' : 'queue',
		})
	}
	const logGroups = planned([
		'log-group',
	])
	for (const item of under(found.logGroups, true)
		.filter(tagged)
		.filter((item) => !logGroups.has(item.name))) {
		rows.push({
			action: 'orphan',
			detail: 'not in the plan — kept with its logs',
			name: item.name,
			type: 'log-group',
		})
	}
	const otherRole = `runs as another role than ${role}`
	const untagged = `has no ${LOCAL_OWNER_TAG}=${owner} tag`
	foreign(
		'function',
		under(found.functions).filter((item) => !runsAsRole(item)),
		otherRole,
	)
	foreign(
		'schedule',
		under(found.schedules).filter((item) => !runsAsRole(item)),
		otherRole,
	)
	foreign(
		'queue',
		under(found.queues).filter((item) => !tagged(item)),
		untagged,
	)
	foreign(
		'log-group',
		under(found.logGroups, true).filter((item) => !tagged(item)),
		untagged,
	)
	return rows
}

/** `arn:aws:events:r:a:event-bus/<bus>` → `arn:aws:events:r:a:rule/<bus>/<rule>`. */
export function ruleArnOf(busArn: string, rule: string): string {
	return busArn.replace(/:event-bus\/(.+)$/, `:rule/$1/${rule}`)
}

/** The short table `local` ends with: type, name, what this run did, detail. */
export function formatRows(rows: LocalRow[]): string[] {
	const width = (pick: (row: LocalRow) => string, title: string) =>
		Math.max(title.length, ...rows.map((row) => pick(row).length))
	const typeWidth = width((row) => row.type, 'TYPE')
	const nameWidth = width((row) => row.name, 'NAME')
	const actionWidth = width((row) => row.action, 'RUN')
	const line = (type: string, name: string, action: string, detail: string) =>
		`${type.padEnd(typeWidth)}  ${name.padEnd(nameWidth)}  ${action.padEnd(actionWidth)}  ${detail}`.trimEnd()
	return [
		line('TYPE', 'NAME', 'RUN', 'DETAIL'),
		...rows.map((row) => line(row.type, row.name, row.action, row.detail)),
	]
}
