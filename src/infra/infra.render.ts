import {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	INFRA_ENV_KEYS,
	UNSET_KEYS_ENV,
} from '@/infra/infra.env.js'
import { type HandlerResourceType, handlerNameOf } from '@/infra/infra.names.js'
import {
	durationSeconds,
	type InfraPlan,
	type PlannedFunction,
	type PlannedHandler,
	type PlannedQueue,
	STREAM_DEFAULTS,
} from '@/infra/infra.plan.js'
import { scheduledEventOf } from '@/workers/aws/aws.envelope.js'
import type { TableChangeType } from '@/workers/stream/stream.types.js'
import {
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_ENV,
	IDEMPOTENCY_TABLE_PARTITION_KEY,
	IDEMPOTENCY_TABLE_TTL_ATTRIBUTE,
} from '@/workers/workers.deduplication.constants.js'
import {
	SECRETS_NAMES_ENV,
	SECRETS_PREFIX_ENV,
	SECRETS_REVISION_ENV,
} from '@/workers/workers.secrets.constants.js'

/** Name of the generated stack file, next to `sst.config.ts`. */
export const GENERATED_FILE = 'sst.generated.ts'

/**
 * The module the generated stack names its resources with: the same
 * `awsResourceName` the CLI checks names with, run once SST knows the stage.
 */
export const NAMES_MODULE = '@turystack/nestjs-events/names'

/**
 * Set by `diff`/`deploy` to the stage's idempotency table name when the
 * table exists in AWS but not in the stack's state — a removed stage left
 * it behind (retained). The stack then adopts it (Pulumi `import`) instead
 * of failing on a table that already exists.
 */
export const IDEMPOTENCY_TABLE_IMPORT_ENV =
	'NESTJS_EVENTS_IMPORT_IDEMPOTENCY_TABLE'

/** Retention for dead-letter queues — the SQS maximum, 14 days. */
const DLQ_RETENTION_SECONDS = 1209600

/**
 * The services the one workers role trusts: Lambda runs every function as
 * it, and EventBridge Scheduler invokes the scheduled ones with it.
 */
export const WORKERS_TRUSTED_SERVICES = [
	'lambda.amazonaws.com',
	'scheduler.amazonaws.com',
] as const

/**
 * What a function running Live in `sst dev` connects with: the stub in AWS
 * and the machine meet on AppSync Events (SST's "IAM credentials" page). The
 * role SST would create grants it; the given role must.
 */
const LIVE_ACTIONS = [
	'appsync:EventConnect',
	'appsync:EventPublish',
	'appsync:EventSubscribe',
]

const ESCAPES: Record<string, string> = {
	"'": "\\'",
	'\\': '\\\\',
	'\n': '\\n',
	'\r': '\\r',
	'\t': '\\t',
}

/**
 * Escapes a string for a single-quoted literal. Line breaks, other control
 * characters and the two Unicode line terminators would otherwise end the
 * literal and leave `sst.generated.ts` unparseable.
 */
function escapeString(value: string) {
	return value.replace(
		// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point — each one is escaped
		/['\\\u0000-\u001f\u2028\u2029]/g,
		(character) =>
			ESCAPES[character] ??
			`\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
	)
}

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/

/** Header line opening each handler block — `  // <Id> — <KIND>`. */
const BLOCK_HEADER = /^ {2}\/\/ (\S+) — /

/**
 * Which handler blocks differ between two renders of `sst.generated.ts` —
 * so `--check` can name the drifted handler instead of just the file.
 * Changes outside any handler block (env keys, app name) come back as
 * `'(shared)'`.
 */
export function driftedBlocks(previous: string, next: string): string[] {
	const split = (content: string) => {
		const blocks = new Map<string, string[]>()
		let current = '(shared)'
		for (const line of content.split('\n')) {
			current =
				BLOCK_HEADER.exec(line)?.[1] ??
				(line === '  return {' ? '(shared)' : current)
			blocks.set(current, [
				...(blocks.get(current) ?? []),
				line,
			])
		}
		return blocks
	}
	const before = split(previous)
	const after = split(next)
	const ids = new Set([
		...before.keys(),
		...after.keys(),
	])
	return [
		...ids,
	]
		.filter((id) => before.get(id)?.join('\n') !== after.get(id)?.join('\n'))
		.sort()
}

/**
 * Serializes plain data as a TypeScript literal: single quotes, bare keys
 * where legal, two-space indent. Deterministic — keys keep insertion order,
 * which the plan already sorts — so regenerating unchanged handlers gives a
 * byte-identical file and `generate --check` can compare it.
 */
export function literal(value: unknown, depth = 0): string {
	const pad = '  '.repeat(depth + 1)
	const close = '  '.repeat(depth)

	if (typeof value === 'string') {
		return `'${escapeString(value)}'`
	}
	const isArray = Array.isArray(value)
	if (isArray) {
		if (value.length === 0) {
			return '[]'
		}
		return `[\n${value.map((item) => `${pad}${literal(item, depth + 1)},`).join('\n')}\n${close}]`
	}
	if (value !== null && typeof value === 'object') {
		const entries = Object.entries(value).filter(
			([, item]) => item !== undefined,
		)
		if (entries.length === 0) {
			return '{}'
		}
		return `{\n${entries
			.map(([key, item]) => {
				const isIdentifier = IDENTIFIER.test(key)
				return `${pad}${isIdentifier ? key : literal(key)}: ${literal(item, depth + 1)},`
			})
			.join('\n')}\n${close}}`
	}
	return String(value)
}

function variableOf(id: string) {
	return id.charAt(0).toLowerCase() + id.slice(1)
}

/**
 * Packages Nest loads lazily and only when a feature needs them — none of
 * which a handler uses. esbuild cannot resolve them, so without marking them
 * external every Nest bundle fails; at runtime Nest's optional loader is never
 * reached for them.
 */
export const NEST_OPTIONAL_EXTERNALS = [
	'@nestjs/microservices',
	'@nestjs/platform-express',
	'@nestjs/websockets',
	'class-transformer',
	'class-validator',
]

/** Lambda's own async retries before an event goes to the failure DLQ. */
const ASYNC_RETRIES = 2

function functionArguments(
	plannedFunction: PlannedFunction,
	asyncRetries: boolean,
	externals: string[] = [],
) {
	const provisioned = (plannedFunction.concurrency?.provisioned ?? 0) > 0
	return {
		architecture: plannedFunction.architecture,
		concurrency: plannedFunction.concurrency,
		handler: plannedFunction.handler,
		memory: plannedFunction.memory,
		nodejs: {
			esbuild: {
				external: [
					...NEST_OPTIONAL_EXTERNALS,
					...externals,
				],
			},
		},
		...(asyncRetries && {
			retries: ASYNC_RETRIES,
		}),
		timeout: plannedFunction.timeout,
		// SST refuses provisioned concurrency on an unversioned function
		...(provisioned && {
			versioning: true,
		}),
	}
}

/** How the generated functions are wired, from the plan's VPC flag and externals. */
type RenderMode = {
	/** Optional peers nothing installed, kept out of every bundle (`InfraPlan.externals`). */
	externals: string[]
	vpc: boolean
}

/**
 * A handler's resource name as emitted code:
 * `name('<domain>', '<slug>', '<type>')`.
 */
function nameOf(handler: PlannedHandler, type: HandlerResourceType) {
	return `name(${literal(handler.domain)}, ${literal(handlerNameOf(handler, type))}, ${literal(type)})`
}

/** What a stream consumer may do with its table's stream, scoped to that stream's ARN. */
const STREAM_ACTIONS = [
	'dynamodb:DescribeStream',
	'dynamodb:GetRecords',
	'dynamodb:GetShardIterator',
]

/**
 * The mapping also lists streams. `ListStreams` takes no resource in IAM, so
 * it can only be granted on `*` — its own statement, so the reads above stay
 * scoped.
 */
const LIST_STREAMS = 'dynamodb:ListStreams'

/** The stream ARN of a planned stream handler, as emitted code. */
function streamArnOf(key: string) {
	return `streams.${key}`
}

/** The wait every resource AWS checks against the role makes for its policy. */
function waitForPolicy(pad: string) {
	return [
		`${pad}options.dependsOn = [`,
		`${pad}  workersPolicy,`,
		`${pad}]`,
	]
}

/**
 * One function's args: the plan's settings, its
 * `<stage>-<project>-<domain>-<handler>-fn` name, the shared environment, the
 * one role — whose inline policy grants everything, SST adds no permission
 * to a given role — the VPC, and for async sources the failure DLQ it hands
 * events to after its retries.
 */
function renderFunction(
	handler: PlannedHandler,
	depth: number,
	mode: RenderMode,
	asyncDlq?: string,
) {
	const body = literal(
		functionArguments(handler.function, asyncDlq !== undefined, mode.externals),
		depth,
	)
	const pad = '  '.repeat(depth + 1)
	// Every resource AWS checks against the role waits for the role's policy:
	// the function (VPC network interfaces) and its failure destination. Set
	// on the resources themselves — a component's dependsOn is not guaranteed
	// to reach them.
	const onFailure = asyncDlq
		? [
				`${pad}  eventInvokeConfig: (args, options) => {`,
				`${pad}    args.destinationConfig = {`,
				`${pad}      onFailure: {`,
				`${pad}        destination: ${asyncDlq}.arn,`,
				`${pad}      },`,
				`${pad}    }`,
				...waitForPolicy(`${pad}    `),
				`${pad}  },`,
			]
		: []
	// O ambiente leva o timeout da própria função: o Lambda não o expõe, e ele
	// limita a reserva in_flight das entregas (deduplicationLeaseOf).
	const extra = [
		`${pad}environment: {`,
		`${pad}  ...environment(),`,
		`${pad}  ${FUNCTION_TIMEOUT_ENV}: '${durationSeconds(handler.function.timeout)}',`,
		`${pad}},`,
		`${pad}name: ${nameOf(handler, 'fn')},`,
		`${pad}role,`,
		`${pad}transform: {`,
		...onFailure,
		`${pad}  function: (_args, options) => {`,
		...waitForPolicy(`${pad}    `),
		`${pad}  },`,
		`${pad}},`,
		...(mode.vpc
			? [
					`${pad}vpc,`,
				]
			: []),
	]
	return body.replace(/\n(\s*)}$/, `\n${extra.join('\n')}\n$1}`)
}

/**
 * A dead-letter queue: `<stage>-<project>-<domain>-<handler>-dlq`, 14-day
 * retention, and kept in AWS when its resource leaves the stack (a renamed
 * handler, `sst remove`) — SST's `removal: 'retain'` does not cover SQS, and
 * the messages are the point.
 */
function renderDlq(variable: string, handler: PlannedHandler) {
	return [
		`  const ${variable} = new sst.aws.Queue(${literal(`${handler.id}Dlq`)}, {`,
		'    transform: {',
		'      queue: (args, options) => {',
		`        args.messageRetentionSeconds = ${DLQ_RETENTION_SECONDS}`,
		`        args.name = ${nameOf(handler, 'dlq')}`,
		'        options.retainOnDelete = true',
		'      },',
		'    },',
		'  })',
	]
}

/** The handler's own queue, `<stage>-<project>-<domain>-<handler>-q`, retained like its DLQ. */
function renderQueue(
	variable: string,
	handler: PlannedHandler,
	dlq: string,
	queue: PlannedQueue,
) {
	return [
		`  const ${variable} = new sst.aws.Queue(${literal(`${handler.id}Queue`)}, {`,
		'    dlq: {',
		`      queue: ${dlq}.arn,`,
		`      retry: ${queue.maxReceive},`,
		'    },',
		'    transform: {',
		'      queue: (args, options) => {',
		`        args.name = ${nameOf(handler, 'q')}`,
		'        options.retainOnDelete = true',
		'      },',
		'    },',
		`    visibilityTimeout: ${literal(queue.visibilityTimeout)},`,
		'  })',
	]
}

/** The function consuming a handler's queue. */
function renderQueueConsumer(
	variable: string,
	handler: PlannedHandler,
	queue: PlannedQueue,
	mode: RenderMode,
) {
	return [
		`  ${variable}.subscribe(${renderFunction(handler, 1, mode)}, {`,
		'    batch: {',
		// the runtime always answers with batchItemFailures, so partial
		// responses are not a choice: without them one bad record retries all
		'      partialResponses: true,',
		`      size: ${queue.batchSize},`,
		...(queue.batchWindow
			? [
					`      window: ${literal(queue.batchWindow)},`,
				]
			: []),
		'    },',
		'    transform: {',
		'      eventSourceMapping: (args, options) => {',
		...(queue.maxConcurrency !== undefined
			? [
					'        args.scalingConfig = {',
					`          maximumConcurrency: ${queue.maxConcurrency},`,
					'        }',
				]
			: []),
		// AWS checks the role can read the queue when it creates the mapping
		...waitForPolicy('        '),
		'      },',
		'    },',
		'  })',
	]
}

/** The rule a subscription creates, named `<stage>-<project>-<domain>-<handler>-rule`. */
function renderRuleName(handler: PlannedHandler) {
	return [
		'    transform: {',
		'      rule: (args) => {',
		`        args.name = ${nameOf(handler, 'rule')}`,
		'      },',
		'    },',
	]
}

/** EventBridge wildcard escaping: `*` and `\` are the only special characters. */
function wildcardEscape(value: string) {
	return value.replace(/[\\*]/g, (character) => `\\${character}`)
}

/**
 * The rule pattern for an S3 handler, on the default bus (the only one S3
 * publishes to). The bucket name pins it to this stage's bucket; a suffix
 * needs a wildcard, since a prefix matcher cannot also check the end.
 */
function renderS3Pattern(
	handler: Extract<
		PlannedHandler,
		{
			kind: 's3'
		}
	>,
) {
	const key = handler.suffix
		? {
				wildcard: `${wildcardEscape(handler.path)}*${wildcardEscape(handler.suffix)}`,
			}
		: {
				prefix: handler.path,
			}
	return [
		'    pattern: {',
		'      detail: {',
		'        bucket: {',
		'          name: [',
		'            bucket.name,',
		'          ],',
		'        },',
		'        object: {',
		`          key: ${literal(
			[
				key,
			],
			5,
		)},`,
		'        },',
		'      },',
		`      detailType: ${literal(handler.events, 3)},`,
		'      source: [',
		"        'aws.s3',",
		'      ],',
		'    },',
	]
}

/**
 * A handler in two parts: the queues it owns, and the wiring that invokes
 * its function. The wiring must wait for the role's policy (AWS checks the
 * role when it creates a queue subscription), and the policy needs the
 * queues' ARNs — so the stack renders every handler's resources first, then
 * the policy, then every handler's wiring.
 */
type RenderedHandler = {
	header: string
	resources: string[]
	wiring: string[]
}

function renderSchedule(
	handler: Extract<
		PlannedHandler,
		{
			kind: 'schedule'
		}
	>,
	name: string,
	dlq: string,
	mode: RenderMode,
): string[] {
	const functionVariable = `${name}Function`
	// Scheduler delivers the input verbatim. Wrapping it in the envelope the
	// AWS adapter recognizes makes it arrive as a `schedule` record whose body
	// is the payload; the placeholders are filled by Scheduler.
	const input = scheduledEventOf({
		id: '<aws.scheduler.execution-id>',
		payload: handler.payload,
		time: '<aws.scheduler.scheduled-time>',
	})
	return [
		`  const ${functionVariable} = new sst.aws.Function(${literal(handler.id)}, ${renderFunction(
			handler,
			1,
			mode,
			dlq,
		)})`,
		// Scheduler invokes the function asynchronously, as the one workers
		// role: a failed run is retried by Lambda, then parked in the DLQ.
		`  new aws.scheduler.Schedule(${literal(`${handler.id}Schedule`)}, {`,
		'    flexibleTimeWindow: {',
		"      mode: 'OFF',",
		'    },',
		`    name: ${nameOf(handler, 'sch')},`,
		`    scheduleExpression: ${literal(handler.schedule)},`,
		...(handler.timezone
			? [
					`    scheduleExpressionTimezone: ${literal(handler.timezone)},`,
				]
			: []),
		'    target: {',
		`      arn: ${functionVariable}.arn,`,
		`      input: JSON.stringify(${literal(input, 3)}),`,
		'      retryPolicy: {',
		'        maximumRetryAttempts: 0,',
		'      },',
		'      roleArn: role,',
		'    },',
		'  }, {',
		'    dependsOn: [',
		'      workersPolicy,',
		'    ],',
		'  })',
	]
}

function renderHandler(
	handler: PlannedHandler,
	mode: RenderMode,
): RenderedHandler {
	const name = variableOf(handler.id)
	const header = `  // ${handler.id} — ${handler.kind}`
	const dlq = `${name}Dlq`
	const queueVariable = `${name}Queue`

	if (handler.kind === 'schedule') {
		return {
			header,
			resources: renderDlq(dlq, handler),
			wiring: renderSchedule(handler, name, dlq, mode),
		}
	}

	if (handler.kind === 'dynamodb-stream') {
		return {
			header,
			// the mapping's on-failure destination: records that exhausted their
			// retries, or aged past maximumRecordAge, leave a pointer here
			resources: renderDlq(dlq, handler),
			wiring: renderStreamConsumer(handler, name, dlq, mode),
		}
	}

	if (handler.kind === 'eventbridge') {
		return {
			header,
			// the bus invokes asynchronously too — same retries-then-DLQ path
			resources: renderDlq(dlq, handler),
			wiring: [
				`  bus.subscribe(${literal(handler.id)}, ${renderFunction(
					handler,
					1,
					mode,
					dlq,
				)}, {`,
				`    pattern: ${literal(handler.pattern, 2)},`,
				...renderRuleName(handler),
				'  })',
			],
		}
	}

	const resources = [
		...renderDlq(dlq, handler),
		...renderQueue(queueVariable, handler, dlq, handler.queue),
	]
	const consumer = renderQueueConsumer(
		queueVariable,
		handler,
		handler.queue,
		mode,
	)

	if (handler.kind === 's3') {
		return {
			header,
			resources,
			wiring: [
				`  defaultBus.subscribeQueue(${literal(handler.id)}, ${queueVariable}, {`,
				...renderS3Pattern(handler),
				...renderRuleName(handler),
				'  })',
				...consumer,
			],
		}
	}

	return {
		header,
		resources,
		wiring: [
			`  bus.subscribeQueue(${literal(handler.id)}, ${queueVariable}, {`,
			`    pattern: ${literal(handler.pattern, 2)},`,
			...renderRuleName(handler),
			'  })',
			...consumer,
		],
	}
}

/** Stream `eventName` per change, for the mapping's filter. */
const EVENT_NAME_OF: Record<TableChangeType, string> = {
	created: 'INSERT',
	deleted: 'REMOVE',
	updated: 'MODIFY',
}

/**
 * The function and the event source mapping reading the table's stream: the
 * one configuration, AWS's recommended — partial batch responses, bisect on
 * error, three retries, records an hour old dropped to the on-failure queue,
 * one batch per shard so order per key holds. `changes` becomes the filter, so
 * the other writes never invoke the function.
 */
function renderStreamConsumer(
	handler: Extract<
		PlannedHandler,
		{
			kind: 'dynamodb-stream'
		}
	>,
	name: string,
	dlq: string,
	mode: RenderMode,
): string[] {
	const functionVariable = `${name}Function`
	const stream = streamArnOf(handler.stream)
	const changeKindCount = Object.keys(EVENT_NAME_OF).length
	const filter =
		handler.changes.length < changeKindCount
			? [
					`    filterCriteria: ${literal(
						{
							filters: [
								{
									pattern: JSON.stringify({
										eventName: handler.changes.map(
											(change) => EVENT_NAME_OF[change],
										),
									}),
								},
							],
						},
						2,
					)},`,
				]
			: []
	return [
		`  const ${functionVariable} = new sst.aws.Function(${literal(handler.id)}, ${renderFunction(
			handler,
			1,
			mode,
		)})`,
		`  new aws.lambda.EventSourceMapping(${literal(`${handler.id}Stream`)}, {`,
		`    batchSize: ${handler.batchSize},`,
		'    bisectBatchOnFunctionError: true,',
		'    destinationConfig: {',
		'      onFailure: {',
		`        destinationArn: ${dlq}.arn,`,
		'      },',
		'    },',
		`    eventSourceArn: ${stream},`,
		...filter,
		`    functionName: ${functionVariable}.arn,`,
		'    functionResponseTypes: [',
		"      'ReportBatchItemFailures',",
		'    ],',
		`    maximumBatchingWindowInSeconds: ${STREAM_DEFAULTS.batchWindowSeconds},`,
		`    maximumRecordAgeInSeconds: ${STREAM_DEFAULTS.maxRecordAgeSeconds},`,
		`    maximumRetryAttempts: ${STREAM_DEFAULTS.maxRetries},`,
		`    parallelizationFactor: ${STREAM_DEFAULTS.parallelization},`,
		"    startingPosition: 'LATEST',",
		// AWS checks the role can read the stream when it creates the mapping
		'  }, {',
		'    dependsOn: [',
		'      workersPolicy,',
		'    ],',
		'  })',
	]
}

function statement(
	actions: string[],
	resources: string[],
	/** `Condition`, as emitted code. */
	condition: string[] = [],
) {
	return [
		'      {',
		"        Effect: 'Allow',",
		'        Action: [',
		...actions.map((action) => `          '${action}',`),
		'        ],',
		...(resources.length === 1 && resources[0] === "'*'"
			? [
					"        Resource: '*',",
				]
			: [
					'        Resource: [',
					...resources.map((resource) => `          ${resource},`),
					'        ],',
				]),
		...condition.map((line) => `        ${line}`),
		'      },',
	]
}

/**
 * Reading the function's secrets: the parameters under the stage's own prefix,
 * decrypted with SSM's default key (`aws/ssm`), through SSM and for those
 * parameters alone. SSM names the parameter in the encryption context.
 */
function secretStatements() {
	const parameters =
		// biome-ignore lint/suspicious/noTemplateCurlyInString: emitted code, the template runs in sst.config
		'$interpolate`arn:aws:ssm:${region}:${account}:parameter${ssm}/*`'
	return [
		...statement(
			[
				'ssm:GetParameters',
			],
			[
				parameters,
			],
		),
		...statement(
			[
				'kms:Decrypt',
			],
			[
				// biome-ignore lint/suspicious/noTemplateCurlyInString: emitted code, the template runs in sst.config
				'$interpolate`arn:aws:kms:${region}:${account}:key/*`',
			],
			[
				'Condition: {',
				"  'ForAnyValue:StringEquals': {",
				"    'kms:ResourceAliases': 'alias/aws/ssm',",
				'  },',
				'  StringEquals: {',
				// biome-ignore lint/suspicious/noTemplateCurlyInString: emitted code, the template runs in sst.config
				"    'kms:ViaService': $interpolate`ssm.${region}.amazonaws.com`,",
				'  },',
				'  StringLike: {',
				`    'kms:EncryptionContext:PARAMETER_ARN': ${parameters},`,
				'  },',
				'},',
			],
		),
	]
}

/** A statement only `sst dev` (or only a deploy) adds: `...($dev ? [ … ] : [])`. */
function onlyWhen(condition: string, lines: string[]) {
	return [
		`      ...(${condition}`,
		'        ? [',
		...lines.map((line) => `    ${line}`),
		'          ]',
		'        : []),',
	]
}

/**
 * What every consumer may do with the idempotency table, scoped to its ARN:
 * claim and complete a delivery (`PutItem`), read it back, release it.
 */
const IDEMPOTENCY_ACTIONS = [
	'dynamodb:DeleteItem',
	'dynamodb:GetItem',
	'dynamodb:PutItem',
]

/** What every function may do with the project bucket. */
const BUCKET_ACTIONS = [
	's3:DeleteObject',
	's3:GetObject',
	's3:ListBucket',
	's3:PutObject',
]

/**
 * The queues of each domain, by the name they share: a role's inline policy
 * holds 10,240 characters, which one ARN per queue passes at some sixty
 * handlers.
 */
function queuesByDomain(
	handlers: readonly PlannedHandler[],
	type: 'dlq' | 'q',
): string[] {
	return [
		...new Set(handlers.map((handler) => handler.domain)),
	]
		.sort()
		.map(
			(domain) =>
				`$interpolate\`arn:aws:sqs:\${region}:\${account}:\${stage}-\${PROJECT}-${domain}-*-${type}\``,
		)
}

/**
 * The inline policy the stack adds to the one role: exactly what this
 * stage's functions and schedules need — logs, the bus, the bucket, their
 * queues and DLQs, invoking the scheduled functions (Scheduler does, as the
 * role), the streams, the stage's secrets, the VPC network interfaces, and in `sst dev` the Live
 * connection. Named per stage, so two stages sharing one role keep separate
 * policies, and removing a stage removes only its own.
 */
function renderRolePolicy(plan: InfraPlan): string[] {
	const queues = queuesByDomain(
		plan.handlers.filter(
			(handler) => handler.kind === 'eventbridge-sqs' || handler.kind === 's3',
		),
		'q',
	)
	// async DLQs, and the on-failure queues of the stream mappings
	const asyncDlqs = queuesByDomain(
		plan.handlers.filter(
			(handler) =>
				handler.kind === 'dynamodb-stream' ||
				handler.kind === 'eventbridge' ||
				handler.kind === 'schedule',
		),
		'dlq',
	)
	// by name, not by the function's ARN: the functions wait for this policy
	const scheduled = plan.handlers
		.filter((handler) => handler.kind === 'schedule')
		.map(
			(handler) =>
				`$interpolate\`arn:aws:lambda:\${region}:\${account}:function:\${${nameOf(handler, 'fn')}}\``,
		)
	const streams = streamKeysOf(plan).map(streamArnOf)
	const indent = (lines: string[]) => lines.map((line) => `  ${line}`)

	return [
		"  // (role) — this stage's grants, added to the one role",
		"  const workersPolicy = new aws.iam.RolePolicy('WorkersRolePolicy', {",
		// biome-ignore lint/suspicious/noTemplateCurlyInString: emitted code, the template runs in sst.config
		'    name: `${stage}-${PROJECT}-workers-policy`,',
		'    policy: $jsonStringify({',
		"      Version: '2012-10-17',",
		'      Statement: [',
		...indent(
			statement(
				[
					'logs:CreateLogGroup',
					'logs:CreateLogStream',
					'logs:PutLogEvents',
				],
				[
					"'*'",
				],
			),
		),
		...indent(
			statement(
				[
					'events:PutEvents',
				],
				[
					'bus.arn',
				],
			),
		),
		...indent(
			statement(IDEMPOTENCY_ACTIONS, [
				'idempotency.arn',
			]),
		),
		...(plan.bucket !== undefined
			? indent(
					statement(BUCKET_ACTIONS, [
						'bucket.arn',
						// biome-ignore lint/suspicious/noTemplateCurlyInString: emitted code, the template runs in sst.config
						'$interpolate`${bucket.arn}/*`',
					]),
				)
			: []),
		...(queues.length > 0
			? indent(
					statement(
						[
							'sqs:ChangeMessageVisibility',
							'sqs:DeleteMessage',
							'sqs:GetQueueAttributes',
							'sqs:ReceiveMessage',
						],
						queues,
					),
				)
			: []),
		...(asyncDlqs.length > 0
			? indent(
					statement(
						[
							'sqs:SendMessage',
						],
						asyncDlqs,
					),
				)
			: []),
		...(scheduled.length > 0
			? indent(
					statement(
						[
							'lambda:InvokeFunction',
						],
						scheduled,
					),
				)
			: []),
		...(streams.length > 0
			? indent([
					...statement(STREAM_ACTIONS, streams),
					...statement(
						[
							LIST_STREAMS,
						],
						[
							"'*'",
						],
					),
				])
			: []),
		...(plan.secretKeys.length > 0
			? onlyWhen('!$dev', secretStatements())
			: []),
		...(plan.vpc
			? onlyWhen(
					'!$dev',
					statement(
						[
							'ec2:AssignPrivateIpAddresses',
							'ec2:CreateNetworkInterface',
							'ec2:DeleteNetworkInterface',
							'ec2:DescribeNetworkInterfaces',
							'ec2:DescribeSubnets',
							'ec2:UnassignPrivateIpAddresses',
						],
						[
							"'*'",
						],
					),
				)
			: []),
		...onlyWhen(
			'$dev',
			statement(LIVE_ACTIONS, [
				"'*'",
			]),
		),
		'      ],',
		'    }),',
		// SST reads a role ARN as role/<name> too, so a path is rejected upstream
		"    role: role.apply((arn) => arn.split('/')[1]),",
		'  })',
	]
}

function renderHandlers(plan: InfraPlan): string {
	const mode = {
		externals: plan.externals ?? [],
		vpc: plan.vpc,
	}
	const rendered = plan.handlers.map((handler) => renderHandler(handler, mode))

	return [
		...rendered.map((handler) =>
			[
				handler.header,
				...handler.resources,
			].join('\n'),
		),
		renderRolePolicy(plan).join('\n'),
		...rendered.map((handler) =>
			[
				handler.header,
				...handler.wiring,
			].join('\n'),
		),
	].join('\n\n')
}

/**
 * The project bucket: `<stage>-<project>-<name>-<hash>-bucket`, with events
 * sent to EventBridge so `s3` handlers can rule on them. The hash comes from
 * the account, region and project — bucket names are global, and it keeps
 * one account's stage from colliding with anyone else's while staying the
 * same on every deploy.
 */
function renderBucket(plan: InfraPlan): string {
	if (plan.bucket === undefined) {
		return ''
	}
	return `  // A short, stable suffix: bucket names are global across every AWS account
  // and region, so the hash covers both.
  const hash = $util
    .all([
      account,
      region,
    ])
    .apply(([accountId, regionName]) => {
      let value = 0x811c9dc5
      for (const character of \`\${accountId}:\${regionName}:\${PROJECT}\`) {
        value = Math.imul(value ^ character.charCodeAt(0), 0x01000193) >>> 0
      }
      return value.toString(16).padStart(8, '0').slice(0, 6)
    })

  const bucket = new sst.aws.Bucket('Bucket', {
    transform: {
      bucket: (args) => {
        args.bucket = hash.apply((value) => bucketName(stage, PROJECT, ${literal(plan.bucket)}, value))
      },
    },
  })

  // S3 publishes to EventBridge — to the account's default bus only.
  new aws.s3.BucketNotification('BucketEvents', {
    bucket: bucket.name,
    eventbridge: true,
  })

  new aws.ssm.Parameter('BucketName', {
    name: \`\${ssm}/${BUCKET_ENV_KEY}\`,
    overwrite: true,
    type: 'String',
    value: bucket.name,
  })

`
}

/**
 * Renders `sst.generated.ts` — the whole workers stack from an
 * {@link InfraPlan}: every name `<stage>-<project>-…-<type>` from
 * `awsResourceName`, one bus, the project bucket, the one role, the
 * SSM-backed environment every function receives — the plain values, and
 * where its secrets are, never their values (none of it in `sst dev`, where
 * the functions run on the machine and read the root `.env`) — and one block
 * per handler.
 */
export function renderGenerated(plan: InfraPlan): string {
	const s3 = plan.handlers.some((handler) => handler.kind === 's3')
	const plainKeys = plan.envKeys.filter((key) => !plan.secretKeys.includes(key))
	const imports = [
		...(plan.bucket !== undefined
			? [
					'bucketName',
				]
			: []),
		'busName',
		'idempotencyTableName',
		'workersResourceName',
		'workersRoleName',
	]
	return `/// <reference path="./.sst/platform/config.d.ts" />

// Generated by @turystack/nestjs-events — do not edit.
// The @Handler decorators and WorkersModule.register are the source;
// run \`nestjs-events generate\`.

import {
${imports.map((item) => `  ${item},`).join('\n')}
} from '${NAMES_MODULE}'

const PROJECT = '${plan.project}'

/** The config schema's keys in every function's environment, read from SSM \`/<stage>/${plan.project}/<KEY>\` at deploy. */
const ENV_KEYS = ${literal(plainKeys)} as const
${renderSecretKeys(plan)}
export function workers() {
  // Stage first, in every name and SSM path.
  const stage = $app.stage
  const ssm = \`/\${stage}/\${PROJECT}\`
  const account = aws.getCallerIdentityOutput().accountId
  const region = aws.getRegionOutput().region

  // <stage>-<project>-<domain>-<handler>-<type>, abbreviated past AWS's limit.
  const name = (
    domain: string,
    handler: string,
    type: 'dlq' | 'fn' | 'q' | 'rule' | 'sch',
  ) => workersResourceName(stage, PROJECT, domain, handler, type)

  // The project bus. Never the AWS default bus, which every stage of the
  // account shares — a dev publish would reach production consumers.
  const bus = new sst.aws.Bus('Bus', {
    transform: {
      bus: (args) => {
        args.name = busName(stage, PROJECT)
      },
    },
  })

  // Where every consumer records the deliveries it already ran
  // (@turystack/nestjs-idempotency, adapter dynamodb): on demand, expired by
  // TTL, kept in AWS when it leaves the stack — it holds what ran. A stage
  // removed and deployed again finds it still there: the CLI then sets
  // ${IDEMPOTENCY_TABLE_IMPORT_ENV} to its name and the stack adopts it
  // (import) instead of failing on "already exists". The arguments below are
  // the ones it was created with, so the import finds nothing to change.
  const idempotencyTable = idempotencyTableName(stage, PROJECT)
  const adoptIdempotency =
    process.env.${IDEMPOTENCY_TABLE_IMPORT_ENV} === idempotencyTable
  const idempotency = new aws.dynamodb.Table('Idempotency', {
    attributes: [
      {
        name: ${literal(IDEMPOTENCY_TABLE_PARTITION_KEY)},
        type: 'S',
      },
    ],
    billingMode: 'PAY_PER_REQUEST',
    hashKey: ${literal(IDEMPOTENCY_TABLE_PARTITION_KEY)},
    name: idempotencyTable,
    ttl: {
      attributeName: ${literal(IDEMPOTENCY_TABLE_TTL_ATTRIBUTE)},
      enabled: true,
    },
  }, {
    ...(adoptIdempotency && {
      import: idempotencyTable,
    }),
    retainOnDelete: true,
  })

  // The API reads the bus name from SSM, where \`turystack-infra up\` writes
  // it before this stack exists (\`workers()\` in infra/infra.ts): one owner
  // for the parameter, and an API task that starts before the first workers
  // deploy still finds it.

${renderBucket(plan)}${
	s3
		? `  // S3 rules live on the default bus; the bucket name keeps stages apart.
  const defaultBus = sst.aws.Bus.get('DefaultBus', 'default')

`
		: ''
}  // The optional keys SSM does not hold for this stage: the CLI checked, and
  // the functions boot without them.
  const unset = (process.env.${UNSET_KEYS_ENV} ?? '').split(',')
  const isSet = (key: string) => !unset.includes(key)

  // In \`sst dev\` every function runs on the developer's machine and reads the
  // root \`.env\` (SST_DEV): a developer's stage keeps nothing in SSM.
  const parameters = $dev
    ? {}
    : Object.fromEntries(
        ENV_KEYS.filter(isSet).map((key) => [
          key,
          // secret: kept out of \`sst diff\` output and encrypted in the state
          $util.secret(
            aws.ssm.getParameterOutput({
              name: \`\${ssm}/\${key}\`,
              withDecryption: true,
            }).value,
          ),
        ]),
      )
${renderSecrets(plan)}
  // A fresh object per function: SST adds its own keys to the one it receives.
  const environment = () => ({
    ...parameters,
${plan.secretKeys.length > 0 ? '    ...secrets,\n' : ''}${plan.bucket !== undefined ? `    ${BUCKET_ENV_KEY}: bucket.name,\n` : ''}    ${BUS_ENV_KEY}: bus.name,
    ${IDEMPOTENCY_TABLE_ENV}: idempotency.name,
  })

${renderInfraInputs(plan)}${renderHandlers(plan)}

  return {
${plan.bucket !== undefined ? '    bucket: bucket.name,\n' : ''}    bus: bus.name,
    idempotency: idempotency.name,
  }
}
`
}

/** The secrets' keys, when the plan has any. */
function renderSecretKeys(plan: InfraPlan): string {
	if (plan.secretKeys.length === 0) {
		return ''
	}
	return `
/** The config schema's keys that are secrets: each function reads them from SSM on its cold start. */
const SECRET_KEYS = ${literal(plan.secretKeys)} as const
`
}

/** Where a function finds its secrets — no value of theirs is in the stack. */
function renderSecrets(plan: InfraPlan): string {
	if (plan.secretKeys.length === 0) {
		return ''
	}
	return `
  // Where the secrets are, never their values. The versions make a deploy after
  // a secret changed start the functions again, and so read the new value.
  const secrets = $dev
    ? {}
    : {
        ${SECRETS_NAMES_ENV}: SECRET_KEYS.filter(isSet).join(','),
        ${SECRETS_PREFIX_ENV}: ssm,
        ${SECRETS_REVISION_ENV}: $util
          .all(
            SECRET_KEYS.filter(isSet).map(
              (key) =>
                aws.ssm.getParameterOutput({
                  name: \`\${ssm}/\${key}\`,
                  withDecryption: false,
                }).version,
            ),
          )
          .apply((versions) => versions.join('.')),
      }
`
}

/** The `STREAM_<TABLE>` SSM keys the plan's stream handlers read, sorted. */
export function streamKeysOf(plan: InfraPlan): string[] {
	return [
		...new Set(
			plan.handlers.flatMap((handler) =>
				handler.kind === 'dynamodb-stream'
					? [
							handler.stream,
						]
					: [],
			),
		),
	].sort()
}

/** The one role this stack creates, when nothing provisions one. */
function renderOwnRole(): string[] {
	return [
		'  // The one role every function runs as and Scheduler invokes the',
		'  // scheduled ones with — never one per function or schedule.',
		'  const workersRole = () =>',
		"    new aws.iam.Role('WorkersRole', {",
		'      assumeRolePolicy: $jsonStringify({',
		"        Version: '2012-10-17',",
		'        Statement: [',
		'          {',
		"            Action: 'sts:AssumeRole',",
		"            Effect: 'Allow',",
		'            Principal: {',
		`              Service: ${literal(
			[
				...WORKERS_TRUSTED_SERVICES,
			],
			7,
		)},`,
		'            },',
		'          },',
		'        ],',
		'      }),',
		'      name: workersRoleName(stage, PROJECT),',
		'    }).arn',
		'',
	]
}

/** The role, VPC and stream ARNs, read from SSM when the plan uses them. */
function renderInfraInputs(plan: InfraPlan): string {
	const lines: string[] = [
		...renderOwnRole(),
	]

	if (plan.role) {
		lines.push(
			`  // @turystack/infra's role on a deployed stage (SSM ${INFRA_ENV_KEYS.role});`,
			"  // on a developer's (`sst dev`), which nothing provisions, this stack's own.",
			'  const role = $dev',
			'    ? workersRole()',
			'    : aws.ssm.getParameterOutput({',
			`        name: \`\${ssm}/${INFRA_ENV_KEYS.role}\`,`,
			'      }).value',
			'',
		)
	} else {
		lines.push('  const role = workersRole()', '')
	}

	if (plan.vpc) {
		const list = (key: string) => [
			'aws.ssm',
			'        .getParameterOutput({',
			`          name: \`\${ssm}/${key}\`,`,
			'        })',
			"        .value.apply((value) => value.split(',').map((item) => item.trim())),",
		]
		lines.push(
			'  // The Postgres VPC — SSM StringLists, comma-separated. In `sst dev` the',
			'  // function runs on the machine and reaches the local database instead.',
			'  const vpc = $dev',
			'    ? undefined',
			'    : {',
			`        privateSubnets: ${list(INFRA_ENV_KEYS.subnets).join('\n')}`,
			`        securityGroups: ${list(INFRA_ENV_KEYS.securityGroups).join('\n')}`,
			'      }',
			'',
		)
	}

	const streams = streamKeysOf(plan)
	if (streams.length > 0) {
		lines.push(
			'  // DynamoDB stream ARNs (SSM STREAM_<TABLE>), until the tables join the stack.',
			'  const streams = {',
			...streams.flatMap((key) => [
				`    ${key}: aws.ssm.getParameterOutput({`,
				`      name: \`\${ssm}/${key}\`,`,
				'    }).value,',
			]),
			'  }',
			'',
		)
	}

	return `${lines.join('\n')}\n`
}

/** Renders the `sst.config.ts` written once, when the app has none. */
export function renderConfig(project: string): string {
	return `/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      home: 'aws',
      // \`-workers\` so another SST app in the monorepo never shares its stack
      name: '${project}-workers',
      // The tags @turystack/infra scopes a stage's deploy role by.
      providers: {
        aws: {
          defaultTags: {
            tags: {
              'turystack:project': '${project}',
              'turystack:stage': input.stage,
            },
          },
        },
      },
      // Same for every stage. Queues are retained on their own (see
      // sst.generated.ts): SST's 'retain' covers buckets and tables, not SQS.
      removal: 'retain',
    }
  },
  async run() {
    const { workers } = await import('./${GENERATED_FILE.replace(/\.ts$/, '')}')
    return workers()
  },
})
`
}
