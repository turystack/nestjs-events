import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { InfraError } from '@/infra/infra.errors.js'
import {
	handlerNameOf,
	handlerSlug,
	workersResourceName,
} from '@/infra/infra.names.js'
import { IDEMPOTENCY_TABLE_ENV } from '@/workers/workers.deduplication.constants.js'
import {
	SECRETS_NAMES_ENV,
	SECRETS_PREFIX_ENV,
	SECRETS_REVISION_ENV,
} from '@/workers/workers.secrets.constants.js'

/**
 * The optional keys SSM does not hold for the stage, comma-separated: set by
 * the CLI for `sst diff` and `sst deploy`, whose stack then leaves them out.
 */
export const UNSET_KEYS_ENV = 'NESTJS_EVENTS_UNSET_KEYS'

/** Total bytes Lambda allows for one function's environment (keys + values). */
export const ENV_SIZE_LIMIT = 4096

/**
 * Bytes a standard SSM parameter holds. The next tier, advanced, holds twice
 * that and is paid — never used.
 */
export const PARAMETER_SIZE_LIMIT = 4096

/** The values over {@link PARAMETER_SIZE_LIMIT}, by name and size, never the value. */
export function oversizedParameters(values: Record<string, string>): string[] {
	return Object.entries(values)
		.map(([name, value]) => ({
			bytes: Buffer.byteLength(value),
			name,
		}))
		.filter(({ bytes }) => bytes > PARAMETER_SIZE_LIMIT)
		.map(
			({ bytes, name }) =>
				`${name}: ${bytes} bytes — split it, or store it compact`,
		)
}

/**
 * What a function receives for its secrets, instead of their values: where
 * they are, which ones, and their versions. Nothing when it has none.
 */
export function secretsEnvironment(
	prefix: string,
	keys: readonly string[],
	revision: string,
): Record<string, string> {
	return keys.length === 0
		? {}
		: {
				[SECRETS_NAMES_ENV]: keys.join(','),
				[SECRETS_PREFIX_ENV]: prefix,
				[SECRETS_REVISION_ENV]: revision,
			}
}

/**
 * Bytes kept free for the variables SST adds on its own — `SST_RESOURCE_App`,
 * `SST_KEY`, `SST_KEY_FILE` — so a deploy that passes the check here cannot
 * still be rejected by Lambda.
 */
export const SST_ENV_RESERVE = 256

/** Env key the generated stack fills with the bus name instead of SSM. */
export const BUS_ENV_KEY = 'EVENT_BUS_NAME'

/** Env key the generated stack fills with the project bucket name. */
export const BUCKET_ENV_KEY = 'BUCKET_NAME'

/**
 * Keys that configure the stack instead of reaching the functions, valued in
 * SSM by `@turystack/infra`. `WorkersModule.register` turns each on
 * (`infra.role`, `infra.vpc`).
 */
export const INFRA_ENV_KEYS = {
	/** ARN of the one IAM role every function runs as. */
	role: 'WORKERS_ROLE_ARN',
	/** StringList of the security groups that reach Postgres. */
	securityGroups: 'WORKERS_VPC_SECURITY_GROUPS',
	/** StringList of the private subnets Postgres lives in. */
	subnets: 'WORKERS_VPC_SUBNETS',
} as const

const INFRA_KEY_SET = new Set<string>(Object.values(INFRA_ENV_KEYS))

/**
 * The SSM key holding a DynamoDB table's stream ARN: `order` → `STREAM_ORDER`,
 * `order_item` / `order-item` / `orderItem` → `STREAM_ORDER_ITEM`. The stack
 * reads it until the tables join the stack. Spelled like
 * `streamEnvName` of `@turystack/nestjs-config/env`, which the CLI does not
 * require — `env-names.test.ts` holds the two together.
 */
export function streamEnvName(table: string): string {
	const snake = table
		.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
		.replaceAll('-', '_')
		.toUpperCase()
	return `STREAM_${snake}`
}

/**
 * Keys Lambda reserves. Setting one fails the deploy, and the runtime already
 * provides them — `AWS_REGION` most commonly sits in a root `.env`.
 */
export const LAMBDA_RESERVED_KEYS = new Set([
	'_HANDLER',
	'_X_AMZN_TRACE_ID',
	'AWS_ACCESS_KEY',
	'AWS_ACCESS_KEY_ID',
	'AWS_DEFAULT_REGION',
	'AWS_EXECUTION_ENV',
	'AWS_LAMBDA_FUNCTION_MEMORY_SIZE',
	'AWS_LAMBDA_FUNCTION_NAME',
	'AWS_LAMBDA_FUNCTION_VERSION',
	'AWS_LAMBDA_INITIALIZATION_TYPE',
	'AWS_LAMBDA_LOG_GROUP_NAME',
	'AWS_LAMBDA_LOG_STREAM_NAME',
	'AWS_LAMBDA_RUNTIME_API',
	'AWS_REGION',
	'AWS_SECRET_ACCESS_KEY',
	'AWS_SESSION_TOKEN',
	'LAMBDA_RUNTIME_DIR',
	'LAMBDA_TASK_ROOT',
])

/** Walks up from `start` to the directory holding `pnpm-workspace.yaml`. */
export function findWorkspaceRoot(start: string): string {
	let directory = path.resolve(start)

	while (true) {
		const holdsWorkspace = existsSync(
			path.join(directory, 'pnpm-workspace.yaml'),
		)
		if (holdsWorkspace) {
			return directory
		}
		const parent = path.dirname(directory)
		if (parent === directory) {
			throw new InfraError(
				`No pnpm-workspace.yaml above ${start} — the workers app must live inside the monorepo`,
			)
		}
		directory = parent
	}
}

/**
 * The key names of a `.env` file, sorted and unique; none without the file,
 * which only a developer's machine has. What the functions receive never
 * comes from here, but from the config schema (`declaredVariables`).
 */
export function readEnvKeys(file: string): string[] {
	const fileExists = existsSync(file)

	if (!fileExists) {
		return []
	}

	const keys = new Set<string>()

	for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
		const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(raw)
		if (match) {
			keys.add(match[1])
		}
	}

	return [
		...keys,
	].sort()
}

/** Splits env keys into what SSM must provide and what is skipped, and why. */
export function partitionEnvKeys(
	keys: string[],
	stack: {
		/** Whether the stack creates the project bucket (and so provides its name). */
		bucket: boolean
	} = {
		bucket: false,
	},
) {
	// the bus name is always the stack's; the bucket's only when it creates one
	const provided = new Set<string>([
		BUS_ENV_KEY,
		IDEMPOTENCY_TABLE_ENV,
		...(stack.bucket
			? [
					BUCKET_ENV_KEY,
				]
			: []),
	])
	return {
		infra: keys.filter((key) => INFRA_KEY_SET.has(key)),
		provided: keys.filter((key) => provided.has(key)),
		reserved: keys.filter(isReservedKey),
		ssm: keys.filter((key) => {
			const isProvided = provided.has(key)
			if (isProvided) {
				return false
			}
			const isReserved = isReservedKey(key)
			if (isReserved) {
				return false
			}
			const isInfra = INFRA_KEY_SET.has(key)
			return !isInfra
		}),
	}
}

/**
 * Lambda's reserved keys, and every other `AWS_*` key: those configure the
 * SDK on a developer machine (`AWS_PROFILE`, `AWS_ENDPOINT_URL`, ...) and in a
 * function they would override the execution role's credentials.
 */
function isReservedKey(key: string) {
	const isLambdaReserved = LAMBDA_RESERVED_KEYS.has(key)
	if (isLambdaReserved) {
		return true
	}
	return key.startsWith('AWS_')
}

/** SSM path prefix holding a stage's values: `/<stage>/<project>` — stage first, like every name. */
export function ssmPrefix(project: string, stage: string) {
	return `/${stage}/${project}`
}

/** Resource name prefix: `<stage>-<project>`. */
export function namePrefix(project: string, stage: string) {
	return `${stage}-${project}`
}

/** The longest function name Lambda accepts. */
export const FUNCTION_NAME_LIMIT = 64

/**
 * A handler's function name: `<stage>-<project>-<domain>-<handler>-fn`, the
 * domain's 3-letter code and the `@Handler` class name in kebab-case without
 * `Handler`, abbreviated past Lambda's 64. The stack names the function this
 * way and the testing invoker calls it by this name.
 *
 * @throws {Error} when the stage, project or domain code is not spelled as one.
 */
export function functionNameOf(
	project: string,
	stage: string,
	domain: string,
	handler: string,
	/** The handler's source: an `eventbridge` one is named `…-direct-fn`. */
	kind = 'eventbridge-sqs',
) {
	return workersResourceName(
		stage,
		project,
		domain,
		handlerNameOf(
			{
				kind,
				slug: handlerSlug(handler),
			},
			'fn',
		),
		'fn',
	)
}

/** Bytes an environment takes against {@link ENV_SIZE_LIMIT}. */
export function envSize(environment: Record<string, string>) {
	// Lambda measures the serialized map, quotes and escapes included — a PEM
	// key's newlines cost two bytes each, not one
	return Buffer.byteLength(JSON.stringify(environment))
}
