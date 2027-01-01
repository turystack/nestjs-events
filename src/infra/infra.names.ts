import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

/**
 * Every name of the workers stack, and the stage and project rules they
 * stand on. Nest-free and dependency-free on purpose: the CLI checks names
 * with it, and the generated `sst.generated.ts` imports it
 * (`@turystack/nestjs-events/names`) to name each resource once SST knows
 * the stage.
 *
 * `awsResourceName` is a copy of `@turystack/infra`'s (`names.ts`), which
 * this package does not depend on (it would pull Pulumi into every workers
 * app), nor it on this one. `infra.names.parity.test.ts` holds the two
 * identical over the same vectors, and the stage rule identical to
 * `stageNameSchema` of `@turystack/nestjs-config/env`.
 */

/** The longest stage name, as `STAGE_NAME_MAX_LENGTH` of `@turystack/nestjs-config/env`. */
export const STAGE_NAME_MAX_LENGTH = 12

/** Lowercase letters and digits, starting with a letter — no `-`, the separator. */
export const STAGE_NAME_PATTERN = /^[a-z][a-z0-9]*$/

/** Names that read as a deploy stage without being spelled as one. */
export const RESERVED_STAGE_NAMES: readonly string[] = [
	'development',
	'prod',
	'production',
	'staging',
]

/** The longest project name. */
export const PROJECT_NAME_MAX_LENGTH = 16

/** Lowercase letters, digits and single `-` between them, starting with a letter. */
export const PROJECT_NAME_PATTERN = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9]))*$/

/**
 * The resource types a name ends in, and the longest name AWS accepts for
 * each: Lambda functions (`fn`), IAM roles (`role`), EventBridge rules
 * (`rule`) and Scheduler schedules (`sch`) 64, SQS queues (`q`) and their
 * dead-letter queues (`dlq`) 80, S3 buckets 63, event buses 256, DynamoDB
 * tables (`table`) 255.
 */
export const RESOURCE_NAME_LIMITS = {
	bucket: 63,
	bus: 256,
	dlq: 80,
	fn: 64,
	q: 80,
	role: 64,
	rule: 64,
	sch: 64,
	table: 255,
} as const

/** The suffix every resource name ends in. */
export type ResourceType = keyof typeof RESOURCE_NAME_LIMITS

/** Hex characters of the hash an abbreviated name carries. */
export const RESOURCE_NAME_HASH_LENGTH = 4

/**
 * The longest handler name: its intent in kebab-case
 * (`expire-checkout-sessions`). With a stage of at most 12, a project of at
 * most 16 and a 3-letter domain code, every name of a 64-character type fits
 * whole — the hash is only a safety net. `gate:handler-name-length` of
 * `@turystack/proof-mode-gates` holds a project to it.
 */
export const HANDLER_NAME_MAX_LENGTH = 25

/** A handler name: lowercase letters and digits, single `-` between words. */
export const HANDLER_NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/

/**
 * A domain code: three lowercase letters, the domain's business-rule id
 * prefix lowercased (`BIL-14` → `bil`).
 */
export const DOMAIN_CODE_PATTERN = /^[a-z]{3}$/

/**
 * The fixed codes of the consumers a library ships into the workers app,
 * by the folder each sits in: `notifications/`
 * (`@turystack/nestjs-notifications`, its `NotificationHandler`),
 * `database-translation/` (`@turystack/nestjs-database`) and
 * `event-outbox/` — the outbox relay `@turystack/nestjs-events` adds to
 * every stack on its own.
 */
export const LIBRARY_DOMAIN_CODES: Readonly<Record<string, string>> = {
	'database-translation': 'trl',
	'event-outbox': 'obx',
	notifications: 'ntf',
}

/**
 * Where a project declares its domain codes: the root `package.json`,
 * `"turystack": { "domainCodes": { "billing": "bil" } }` — one per package
 * of `domains/`.
 */
export const DOMAIN_CODES_KEY = 'domainCodes'

const RESOURCE_NAME_MIDDLE = /^[a-z0-9-]*$/

/** Why `stage` is no stage name, or `undefined` when it is one. */
export function stageNameProblem(stage: string): string | undefined {
	if (stage.length > STAGE_NAME_MAX_LENGTH || !STAGE_NAME_PATTERN.test(stage)) {
		return `Stage "${stage}" must be at most ${STAGE_NAME_MAX_LENGTH} lowercase letters and digits, starting with a letter — no -, it separates the stage from the project in every name`
	}
	if (RESERVED_STAGE_NAMES.includes(stage)) {
		return `Stage "${stage}" reads as a deploy stage — spell it dev, stg or prd, or pick your own name`
	}
	return undefined
}

/** Why `project` is no project name, or `undefined` when it is one. */
export function projectNameProblem(project: string): string | undefined {
	if (
		project.length > PROJECT_NAME_MAX_LENGTH ||
		!PROJECT_NAME_PATTERN.test(project)
	) {
		return `Project "${project}" must be at most ${PROJECT_NAME_MAX_LENGTH} lowercase letters, digits and single -, starting with a letter`
	}
	return undefined
}

/**
 * The name of one resource: `<stage>-<project>-<name>-<type>` — stage first,
 * the type always last. Over AWS's limit for its type it is abbreviated,
 * deterministically: `<stage>-<project>-` and `-<type>` kept, the middle
 * cut, and the first {@link RESOURCE_NAME_HASH_LENGTH} hex characters of the
 * sha256 of the full name put before the type
 * (`christopher1-acme-marketplace-ntf-notify-organization-me-e86e-fn`, 64).
 *
 * @throws {Error} when the stage, project or name is not spelled as one.
 */
export function awsResourceName(
	stage: string,
	project: string,
	name: string,
	type: ResourceType,
): string {
	const problem = stageNameProblem(stage) ?? projectNameProblem(project)
	if (problem) {
		throw new Error(problem)
	}
	if (!RESOURCE_NAME_MIDDLE.test(name)) {
		throw new Error(
			`Resource name "${name}" must be lowercase letters, digits and -`,
		)
	}
	const limit = RESOURCE_NAME_LIMITS[type]
	const prefix = `${stage}-${project}-`
	const suffix = `-${type}`
	const middle = name.replace(/^-+|-+$/g, '')
	const full = middle ? `${prefix}${middle}${suffix}` : `${prefix}${type}`

	if (full.length <= limit) {
		return full
	}

	const hash = createHash('sha256')
		.update(full)
		.digest('hex')
		.slice(0, RESOURCE_NAME_HASH_LENGTH)
	const room =
		limit - prefix.length - suffix.length - RESOURCE_NAME_HASH_LENGTH - 1
	const kept = middle.slice(0, room).replace(/-+$/, '')

	return `${prefix}${kept ? `${kept}-` : ''}${hash}${suffix}`
}

/** The types of one handler's resources. */
export type HandlerResourceType = Exclude<
	ResourceType,
	'bucket' | 'bus' | 'role' | 'table'
>

/**
 * What one workers handler is called by everywhere: `<dom>-<handler>` — its
 * domain's 3-letter code and its name (`bil-expire-checkout-sessions`). It
 * is the middle of every resource name of the handler and the name of its
 * bundle: `<dom>-<handler>.mjs`, Lambda handler `<dom>-<handler>.handler`
 * (no dot inside it: the runtime cuts the module name at the first dot).
 *
 * @throws {Error} when the code is not three lowercase letters or the
 * handler is not kebab-case.
 */
export function workersBundleName(domain: string, handler: string): string {
	if (!DOMAIN_CODE_PATTERN.test(domain)) {
		throw new Error(
			`Domain code "${domain}" must be three lowercase letters — the domain's rule id prefix (BIL → bil)`,
		)
	}
	if (!HANDLER_NAME_PATTERN.test(handler)) {
		throw new Error(
			`Handler name "${handler}" must be kebab-case: lowercase letters and digits, single - between words`,
		)
	}
	return `${domain}-${handler}`
}

/**
 * A resource of one handler: `<stage>-<project>-<dom>-<handler>-<type>` —
 * its function (`fn`), queue (`q`), DLQ (`dlq`), rule (`rule`) or schedule
 * (`sch`).
 */
export function workersResourceName(
	stage: string,
	project: string,
	domain: string,
	handler: string,
	type: HandlerResourceType,
): string {
	return awsResourceName(
		stage,
		project,
		workersBundleName(domain, handler),
		type,
	)
}

/**
 * The handler part of a resource's name: `-direct` after the function and the
 * rule of an `eventbridge` handler, which the bus invokes with no queue. A
 * handler that gains or loses its queue is then created beside the one that is
 * running, never over it: with one name, the deploy would refuse the function
 * that already exists, and would delete the rule it had just rewritten.
 */
export function handlerNameOf(
	handler: {
		kind: string
		slug: string
	},
	type: HandlerResourceType,
): string {
	return handler.kind === 'eventbridge' && (type === 'fn' || type === 'rule')
		? `${handler.slug}-direct`
		: handler.slug
}

/**
 * The one role the whole workers app runs as:
 * `<stage>-<project>-workers-role` — `workers`, not a domain code: one role
 * for the whole app.
 */
export function workersRoleName(stage: string, project: string): string {
	return awsResourceName(stage, project, 'workers', 'role')
}

/**
 * The stage's idempotency table: `<stage>-<project>-idempotency-table` —
 * where every consumer records the deliveries it already ran
 * (`@turystack/nestjs-idempotency`, adapter `dynamodb`).
 */
export function idempotencyTableName(stage: string, project: string): string {
	return awsResourceName(stage, project, 'idempotency', 'table')
}

/** The project bus: `<stage>-<project>-bus`. */
export function busName(stage: string, project: string): string {
	return awsResourceName(stage, project, '', 'bus')
}

/**
 * The project bucket: `<stage>-<project>-<bucket>-<hash>-bucket`, the hash
 * of the account, region and project — bucket names are global.
 */
export function bucketName(
	stage: string,
	project: string,
	bucket: string,
	hash: string,
): string {
	return awsResourceName(stage, project, `${bucket}-${hash}`, 'bucket')
}

/**
 * The name a handler class gives its resources: kebab-case, without a
 * trailing `Handler` — `SendWelcomeEmailHandler` → `send-welcome-email`.
 */
export function handlerSlug(className: string): string {
	const kebab = className
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/([A-Z])([A-Z][a-z])/g, '$1-$2')
		.replaceAll('_', '-')
		.toLowerCase()
		.replace(/-+/g, '-')
		.replace(/^-|-$/g, '')
	const slug = kebab.replace(/-handler$/, '')
	return slug || kebab
}

/**
 * The domain code of a handler, from where its entry sits in the workers
 * app — `src/…` or its compiled `dist/…`, any prefix before the folder
 * works: `domains/<domain>/<name>.handler.*` takes the code `codes` declares
 * for `<domain>`; a library's consumer, `email/…`, `whatsapp/…` or
 * `database-translation/…`, its fixed code ({@link LIBRARY_DOMAIN_CODES}).
 * `undefined` when the path is neither, or the domain declares no code.
 */
export function handlerDomainCode(
	file: string,
	codes: Readonly<Record<string, string>>,
): string | undefined {
	const parts = file.split(/[\\/]/)
	const domains = parts.lastIndexOf('domains')
	if (domains >= 0 && domains < parts.length - 2) {
		const domain = parts[domains + 1]
		return Object.hasOwn(codes, domain) ? codes[domain] : undefined
	}
	const folder = parts.at(-2)
	return folder !== undefined && Object.hasOwn(LIBRARY_DOMAIN_CODES, folder)
		? LIBRARY_DOMAIN_CODES[folder]
		: undefined
}

/**
 * The domain codes a project declares, read from the root `package.json`
 * of `root` (`turystack.domainCodes`). Empty when it declares none.
 *
 * @throws {Error} when the key is there but is not an object of
 * three-letter codes, or two domains — or a domain and a library's
 * consumer — share a code.
 */
export function readDomainCodes(root: string): Record<string, string> {
	const manifest = path.join(root, 'package.json')
	if (!existsSync(manifest)) {
		return {}
	}
	const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as {
		turystack?: Record<string, unknown>
	}
	const declared = parsed.turystack?.[DOMAIN_CODES_KEY]
	if (declared === undefined) {
		return {}
	}
	if (
		declared === null ||
		typeof declared !== 'object' ||
		Array.isArray(declared)
	) {
		throw new Error(
			`${manifest}: turystack.${DOMAIN_CODES_KEY} must map each domain to its 3-letter code`,
		)
	}
	const codes: Record<string, string> = {}
	const owners = new Map<string, string>(
		Object.entries(LIBRARY_DOMAIN_CODES).map(([folder, code]) => [
			code,
			`the library consumer ${folder}/`,
		]),
	)
	for (const [domain, code] of Object.entries(declared)) {
		if (typeof code !== 'string' || !DOMAIN_CODE_PATTERN.test(code)) {
			throw new Error(
				`${manifest}: turystack.${DOMAIN_CODES_KEY}.${domain} must be three lowercase letters — the domain's rule id prefix (BIL → bil)`,
			)
		}
		const owner = owners.get(code)
		if (owner !== undefined) {
			throw new Error(
				`${manifest}: turystack.${DOMAIN_CODES_KEY} gives "${code}" to ${owner} and ${domain} — a code names one domain`,
			)
		}
		owners.set(code, domain)
		codes[domain] = code
	}
	return codes
}
