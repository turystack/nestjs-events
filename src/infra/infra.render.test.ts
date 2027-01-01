import { describe, expect, it } from 'vitest'

import { UNSET_KEYS_ENV } from '@/infra/infra.env.js'
import type { InfraPlan, PlannedHandler } from '@/infra/infra.plan.js'
import { type Recorded, runStack } from '@/infra/infra.render.harness.js'
import {
	driftedBlocks,
	GENERATED_FILE,
	IDEMPOTENCY_TABLE_IMPORT_ENV,
	literal,
	NAMES_MODULE,
	NEST_OPTIONAL_EXTERNALS,
	renderConfig,
	renderGenerated,
} from '@/infra/infra.render.js'

const plannedFunction = {
	architecture: 'arm64',
	handler: 'dist/x.handler.handler',
	memory: '512 MB',
	timeout: '90 seconds',
} as const

type Kind<K extends PlannedHandler['kind']> = Extract<
	PlannedHandler,
	{
		kind: K
	}
>

const busHandler: Kind<'eventbridge'> = {
	domain: 'ord',
	function: {
		...plannedFunction,
		handler: 'dist/orders/notify.handler.handler',
	},
	id: 'NotifyOrder',
	kind: 'eventbridge',
	pattern: {
		detailType: [
			'order.created',
		],
		source: [
			'orders-api',
		],
	},
	slug: 'notify-order',
}

const queueHandler: Kind<'eventbridge-sqs'> = {
	domain: 'ord',
	function: {
		...plannedFunction,
		concurrency: {
			reserved: 5,
		},
		handler: 'dist/orders/reserve.handler.handler',
		timeout: '1 minute',
	},
	id: 'ReserveStock',
	kind: 'eventbridge-sqs',
	pattern: {
		detailType: [
			'order.created',
		],
	},
	queue: {
		batchSize: 10,
		maxReceive: 3,
		visibilityTimeout: '360 seconds',
	},
	slug: 'reserve-stock',
}

/** The one e-mail queue: every e-mail event in one rule. */
const emailHandler: Kind<'eventbridge-sqs'> = {
	...queueHandler,
	domain: 'eml',
	function: {
		...plannedFunction,
		handler: 'dist/email.handler.handler',
	},
	id: 'SendEmailHandler',
	pattern: {
		detailType: [
			'iam.code_requested',
			'iam.member_invited',
			'iam.user_signed_up',
		],
	},
	queue: {
		batchSize: 10,
		maxReceive: 3,
		visibilityTimeout: '540 seconds',
	},
	slug: 'email',
}

const scheduleHandler: Kind<'schedule'> = {
	domain: 'ord',
	function: {
		...plannedFunction,
		handler: 'dist/nightly.handler.handler',
	},
	id: 'Nightly',
	kind: 'schedule',
	payload: {
		kind: 'nightly',
	},
	schedule: 'cron(0 3 * * ? *)',
	slug: 'nightly',
	timezone: 'America/Sao_Paulo',
}

const s3Handler: Kind<'s3'> = {
	domain: 'ord',
	events: [
		'Object Created',
	],
	function: {
		...plannedFunction,
		handler: 'dist/avatar.handler.handler',
	},
	id: 'ResizeAvatar',
	kind: 's3',
	path: 'avatars/',
	queue: {
		batchSize: 10,
		maxReceive: 3,
		visibilityTimeout: '540 seconds',
	},
	slug: 'resize-avatar',
	suffix: '.png',
}

const streamHandler: Kind<'dynamodb-stream'> = {
	batchSize: 100,
	changes: [
		'created',
	],
	domain: 'ord',
	function: {
		...plannedFunction,
		handler: 'dist/order-stream.handler.handler',
	},
	id: 'IndexOrder',
	kind: 'dynamodb-stream',
	slug: 'index-order',
	stream: 'STREAM_ORDER',
	table: 'order',
}

const every = [
	busHandler,
	emailHandler,
	queueHandler,
	s3Handler,
	scheduleHandler,
	streamHandler,
]

function planOf(...handlers: PlannedHandler[]): InfraPlan & {
	handlers: PlannedHandler[]
} {
	return {
		envKeys: [
			'DATABASE_URL',
			'EMAIL_FROM',
			'REDIS_URL',
		],
		handlers,
		project: 'acme',
		role: false,
		secretKeys: [
			'DATABASE_URL',
			'REDIS_URL',
		],
		vpc: false,
		// s3 handlers listen to the project bucket: the planner refuses one without it
		...(handlers.some((handler) => handler.kind === 's3') && {
			bucket: 'files',
		}),
	}
}

/** Every statement of the role's inline policy. */
function statementsOf(run: ReturnType<typeof runStack>) {
	const [policy] = run.of('aws:iam:RolePolicy')
	return (
		JSON.parse(String(policy.args.policy)) as {
			Statement: {
				Action: string[]
				Condition?: unknown
				Resource: string | string[]
			}[]
		}
	).Statement
}

function actionsOf(run: ReturnType<typeof runStack>) {
	return statementsOf(run).flatMap((statement) => statement.Action)
}

const physicalNames = (records: Recorded[]) =>
	records.map((record) => String(record.args.name)).sort()

describe('literal', () => {
	it('renders scalars', () => {
		expect(literal('text')).toBe("'text'")
		expect(literal(42)).toBe('42')
		expect(literal(true)).toBe('true')
		expect(literal(null)).toBe('null')
	})

	it('escapes single quotes and backslashes', () => {
		expect(literal("it's")).toBe("'it\\'s'")
		expect(literal('C:\\dir')).toBe("'C:\\\\dir'")
		expect(literal("\\'")).toBe("'\\\\\\''")
	})

	it('produces strings that evaluate back to the input', () => {
		for (const value of [
			"it's",
			'C:\\dir\\',
			"\\'",
			'"double"',
			'tab\there',
		]) {
			expect(new Function(`return ${literal(value)}`)()).toBe(value)
		}
	})

	// BUG infra.render.ts:27 — only `\` and `'` are escaped, so a newline (or
	// carriage return) in a string, e.g. a schedule payload `{ text: 'a\nb' }`,
	// is emitted raw inside a single-quoted literal and sst.generated.ts no
	// longer parses ("Invalid or unexpected token").
	it('escapes line breaks so the output still parses', () => {
		expect(new Function(`return ${literal('line 1\nline 2')}`)()).toBe(
			'line 1\nline 2',
		)
	})

	it('round-trips every control character and line terminator', () => {
		const nasty = "tab\tcr\rnul\u0000bell\u0007ls\u2028ps\u2029q'b\\"
		expect(new Function(`return ${literal(nasty)}`)()).toBe(nasty)
		// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting no raw control character survives
		expect(literal(nasty)).not.toMatch(/[\u0000-\u001f\u2028\u2029]/)
	})

	it('renders empty containers inline', () => {
		expect(literal([])).toBe('[]')
		expect(literal({})).toBe('{}')
	})

	it('expands arrays and objects with a two-space indent and trailing commas', () => {
		expect(
			literal({
				list: [
					1,
					'a',
				],
				nested: {
					deep: true,
				},
			}),
		).toBe(
			[
				'{',
				'  list: [',
				'    1,',
				"    'a',",
				'  ],',
				'  nested: {',
				'    deep: true,',
				'  },',
				'}',
			].join('\n'),
		)
	})

	it('quotes keys that are not identifiers and keeps legal ones bare', () => {
		// insertion order is kept (the input below is in Biome's key order)
		expect(
			literal({
				_ok: 3,
				$ok: 1,
				'1st': 2,
				'detail-type': 4,
				"it's": 5,
				ok1: 6,
			}),
		).toBe(
			[
				'{',
				'  _ok: 3,',
				'  $ok: 1,',
				"  '1st': 2,",
				"  'detail-type': 4,",
				"  'it\\'s': 5,",
				'  ok1: 6,',
				'}',
			].join('\n'),
		)
	})

	it('drops undefined properties', () => {
		expect(
			literal({
				a: 1,
				b: undefined,
			}),
		).toBe('{\n  a: 1,\n}')
		expect(
			literal({
				b: undefined,
			}),
		).toBe('{}')
	})

	it('indents from the given depth', () => {
		expect(
			literal(
				[
					1,
				],
				2,
			),
		).toBe('[\n      1,\n    ]')
	})

	it('evaluates back to the same data', () => {
		const data = {
			'detail-type': 'Scheduled Event',
			list: [
				{
					a: "b'c",
				},
				[],
				{},
				null,
				false,
				-1.5,
			],
		}

		expect(new Function(`return ${literal(data)}`)()).toEqual(data)
	})
})

describe('renderGenerated', () => {
	it('is deterministic: the same plan renders the same bytes', () => {
		expect(renderGenerated(planOf(...every))).toBe(
			renderGenerated(planOf(...every)),
		)
	})

	it('imports the names from the one naming module, nothing else', () => {
		const source = renderGenerated(planOf(busHandler))

		expect(NAMES_MODULE).toBe('@turystack/nestjs-events/names')
		expect(source.match(/^import /gm)).toEqual([
			'import ',
		])
		expect(source).toContain(
			`import {\n  busName,\n  idempotencyTableName,\n  workersResourceName,\n  workersRoleName,\n} from '${NAMES_MODULE}'`,
		)
		expect(
			renderGenerated({
				...planOf(s3Handler),
				bucket: 'files',
			}),
		).toContain('  bucketName,\n')
	})

	it('marks the optional Nest packages external in every function', () => {
		const run = runStack(renderGenerated(planOf(...every)), {
			stage: 'dev',
		})

		for (const fn of run.of('sst:Function')) {
			expect(fn.args.nodejs).toEqual({
				esbuild: {
					external: NEST_OPTIONAL_EXTERNALS,
				},
			})
		}
	})

	describe('names: <stage>-<project>-…, always ending in the type', () => {
		it('names the bus, every function, queue, DLQ, rule and schedule', () => {
			const run = runStack(
				renderGenerated({
					...planOf(...every),
					bucket: 'files',
				}),
				{
					stage: 'dev',
				},
			)

			expect(physicalNames(run.of('sst:Bus'))).toEqual([
				'default',
				'dev-acme-bus',
			])
			expect(physicalNames(run.of('sst:Function'))).toEqual([
				'dev-acme-eml-email-fn',
				'dev-acme-ord-index-order-fn',
				'dev-acme-ord-nightly-fn',
				'dev-acme-ord-notify-order-direct-fn',
				'dev-acme-ord-reserve-stock-fn',
				'dev-acme-ord-resize-avatar-fn',
			])
			expect(physicalNames(run.of('sst:Queue'))).toEqual([
				'dev-acme-eml-email-dlq',
				'dev-acme-eml-email-q',
				'dev-acme-ord-index-order-dlq',
				'dev-acme-ord-nightly-dlq',
				'dev-acme-ord-notify-order-dlq',
				'dev-acme-ord-reserve-stock-dlq',
				'dev-acme-ord-reserve-stock-q',
				'dev-acme-ord-resize-avatar-dlq',
				'dev-acme-ord-resize-avatar-q',
			])
			expect(
				physicalNames([
					...run.of('sst:BusSubscription'),
					...run.of('sst:BusQueueSubscription'),
				]),
			).toEqual([
				'dev-acme-eml-email-rule',
				'dev-acme-ord-notify-order-direct-rule',
				'dev-acme-ord-reserve-stock-rule',
				'dev-acme-ord-resize-avatar-rule',
			])
			expect(physicalNames(run.of('aws:scheduler:Schedule'))).toEqual([
				'dev-acme-ord-nightly-sch',
			])
			expect(physicalNames(run.of('aws:iam:Role'))).toEqual([
				'dev-acme-workers-role',
			])
			expect(run.byId('Bucket').args.bucket).toMatch(
				/^dev-acme-files-[0-9a-f]{6}-bucket$/,
			)
		})

		it('a handler that loses its queue shares only the DLQ with the one it replaces', () => {
			const namesOf = (handler: PlannedHandler) => {
				const run = runStack(renderGenerated(planOf(handler)), {
					stage: 'dev',
				})
				return [
					'sst:Function',
					'sst:Queue',
					'sst:BusSubscription',
					'sst:BusQueueSubscription',
				].flatMap((type) => physicalNames(run.of(type)))
			}
			const queued = namesOf({
				...queueHandler,
				slug: busHandler.slug,
			})

			expect(
				namesOf(busHandler).filter((name) => queued.includes(name)),
			).toEqual([
				'dev-acme-ord-notify-order-dlq',
			])
		})

		it('abbreviates a name past AWS’s limit, keeping the prefix and the type', () => {
			const long: Kind<'schedule'> = {
				...scheduleHandler,
				id: 'RecomputeOrganizationUsageTotalsHandler',
				slug: 'recompute-organization-usage-totals',
			}
			const run = runStack(
				renderGenerated({
					...planOf(long),
					project: 'acme-marketplace',
				}),
				{
					stage: 'christopher1',
				},
			)

			for (const record of [
				...run.of('sst:Function'),
				...run.of('aws:scheduler:Schedule'),
				...run.of('aws:iam:Role'),
			]) {
				expect(String(record.args.name).length).toBeLessThanOrEqual(64)
				expect(String(record.args.name)).toMatch(
					/^christopher1-acme-marketplace-/,
				)
			}
			expect(run.of('aws:scheduler:Schedule')[0].args.name).toMatch(
				/^christopher1-acme-marketplace-ord-recompute-organizatio-[0-9a-f]{4}-sch$/,
			)
			expect(run.of('sst:Function')[0].args.name).toMatch(
				/^christopher1-acme-marketplace-ord-recompute-organization-[0-9a-f]{4}-fn$/,
			)
		})

		it('keeps the stage first in every SSM path', () => {
			const run = runStack(
				renderGenerated({
					...planOf(busHandler),
					bucket: 'files',
				}),
				{
					stage: 'stg',
				},
			)

			// EVENT_BUS_NAME is written by `turystack-infra up`, not by this stack.
			expect(physicalNames(run.of('aws:ssm:Parameter'))).toEqual([
				'/stg/acme/BUCKET_NAME',
			])
		})
	})

	describe('one role for the whole workers app', () => {
		it('runs every function, and Scheduler, as the one role', () => {
			const run = runStack(renderGenerated(planOf(...every)), {
				stage: 'dev',
			})
			const [role] = run.of('aws:iam:Role')
			const arn = 'arn:aws:iam::123456789012:role/dev-acme-workers-role'

			expect(run.of('aws:iam:Role')).toHaveLength(1)
			expect(
				JSON.parse(String(role.args.assumeRolePolicy)).Statement[0].Principal,
			).toEqual({
				Service: [
					'lambda.amazonaws.com',
					'scheduler.amazonaws.com',
				],
			})
			for (const fn of run.of('sst:Function')) {
				expect(fn.args.role).toBe(arn)
				expect(fn.args.permissions).toBeUndefined()
			}
			expect(
				(
					run.of('aws:scheduler:Schedule')[0].args.target as {
						roleArn: string
					}
				).roleArn,
			).toBe(arn)
			expect(run.of('aws:iam:RolePolicy')[0].args.role).toBe(
				'dev-acme-workers-role',
			)
		})

		it("reads @turystack/infra's role from SSM on a deployed stage and creates none", () => {
			const run = runStack(
				renderGenerated({
					...planOf(...every),
					role: true,
				}),
				{
					stage: 'stg',
				},
			)

			expect(run.of('aws:iam:Role')).toEqual([])
			for (const fn of run.of('sst:Function')) {
				expect(fn.args.role).toBe('ssm:/stg/acme/WORKERS_ROLE_ARN')
			}
			expect(
				(
					run.of('aws:scheduler:Schedule')[0].args.target as {
						roleArn: string
					}
				).roleArn,
			).toBe('ssm:/stg/acme/WORKERS_ROLE_ARN')
		})

		it('creates its own role in sst dev, where nothing provisions one', () => {
			const run = runStack(
				renderGenerated({
					...planOf(busHandler),
					role: true,
				}),
				{
					dev: true,
					stage: 'joao',
				},
			)

			expect(physicalNames(run.of('aws:iam:Role'))).toEqual([
				'joao-acme-workers-role',
			])
			expect(run.of('sst:Function')[0].args.role).toBe(
				'arn:aws:iam::123456789012:role/joao-acme-workers-role',
			)
		})

		it('makes every resource AWS checks against the role wait for its policy', () => {
			const run = runStack(renderGenerated(planOf(...every)), {
				stage: 'dev',
			})

			for (const fn of run.of('sst:Function')) {
				expect(fn.dependsOn).toEqual([
					'WorkersRolePolicy',
				])
			}
			for (const record of [
				...run.of('sst:QueueSubscription'),
				...run.of('aws:lambda:EventSourceMapping'),
				...run.of('aws:scheduler:Schedule'),
			]) {
				expect(record.dependsOn).toEqual([
					'WorkersRolePolicy',
				])
			}
			expect(run.byId('NotifyOrder').args.eventInvokeDependsOn).toEqual([
				'WorkersRolePolicy',
			])
		})

		it('grants exactly what the handlers need, Scheduler invoking the scheduled function by name', () => {
			const run = runStack(
				renderGenerated({
					...planOf(...every),
					bucket: 'files',
				}),
				{
					stage: 'dev',
				},
			)
			const statements = statementsOf(run)
			const resourcesOf = (action: string) => {
				const resource = statements.find((statement) =>
					statement.Action.includes(action),
				)?.Resource
				return Array.isArray(resource)
					? [
							...resource,
						].sort()
					: resource
			}

			expect(resourcesOf('lambda:InvokeFunction')).toEqual([
				'arn:aws:lambda:us-east-1:123456789012:function:dev-acme-ord-nightly-fn',
			])
			expect(resourcesOf('sqs:ReceiveMessage')).toEqual([
				'arn:aws:sqs:us-east-1:123456789012:dev-acme-eml-*-q',
				'arn:aws:sqs:us-east-1:123456789012:dev-acme-ord-*-q',
			])
			expect(resourcesOf('sqs:SendMessage')).toEqual([
				'arn:aws:sqs:us-east-1:123456789012:dev-acme-ord-*-dlq',
			])
			expect(resourcesOf('events:PutEvents')).toEqual([
				'arn:sst:Bus:dev-acme-bus',
			])
			expect(resourcesOf('dynamodb:GetRecords')).toEqual([
				'ssm:/dev/acme/STREAM_ORDER',
			])
			expect(resourcesOf('s3:GetObject')).toEqual([
				expect.stringMatching(/files-[0-9a-f]{6}-bucket$/),
				expect.stringMatching(/files-[0-9a-f]{6}-bucket\/\*$/),
			])
			expect(run.of('aws:iam:RolePolicy')[0].args.name).toBe(
				'dev-acme-workers-policy',
			)
		})

		it('keeps the policy under what IAM takes, however many queues there are', () => {
			const consumers = Array.from(
				{
					length: 200,
				},
				(_, index) => ({
					...queueHandler,
					id: `${queueHandler.id}${index}`,
					slug: `${queueHandler.slug}-${index}`,
				}),
			)
			const run = runStack(renderGenerated(planOf(...consumers)), {
				stage: 'dev',
			})

			expect(run.of('aws:iam:RolePolicy')).toHaveLength(1)
			expect(
				String(run.of('aws:iam:RolePolicy')[0].args.policy).length,
			).toBeLessThan(10_240)
		})

		it('adds no scheduler role, no per-function permissions, anywhere', () => {
			const source = renderGenerated(planOf(...every))

			expect(source).not.toContain('scheduler`')
			expect(source).not.toContain('permissions:')
			expect(source).not.toContain('CronV2')
		})
	})

	describe('optional keys SSM does not hold', () => {
		it('leaves out the keys the CLI names, plain and secret', () => {
			const { environment } = runStack(renderGenerated(planOf(busHandler)), {
				env: {
					[UNSET_KEYS_ENV]: 'EMAIL_FROM,REDIS_URL',
				},
				stage: 'stg',
			}).byId('NotifyOrder').args as {
				environment: Record<string, string>
			}

			expect(environment).not.toHaveProperty('EMAIL_FROM')
			expect(environment.SECRETS_NAMES).toBe('DATABASE_URL')
			expect(environment.SECRETS_REVISION).toBe('7')
		})
	})

	describe('sst dev', () => {
		const plan = {
			...planOf(busHandler, scheduleHandler),
			role: true,
			vpc: true,
		}

		it('gives the functions nothing from SSM: they read the root .env', () => {
			const deployed = runStack(renderGenerated(plan), {
				stage: 'stg',
			})
			const live = runStack(renderGenerated(plan), {
				dev: true,
				stage: 'joao',
			})

			expect(deployed.byId('NotifyOrder').args.environment).toEqual({
				EMAIL_FROM: 'ssm:/stg/acme/EMAIL_FROM',
				EVENT_BUS_NAME: 'stg-acme-bus',
				FUNCTION_TIMEOUT_SECONDS: '90',
				IDEMPOTENCY_TABLE_NAME: 'stg-acme-idempotency-table',
				SECRETS_NAMES: 'DATABASE_URL,REDIS_URL',
				SECRETS_PREFIX: '/stg/acme',
				SECRETS_REVISION: '7.7',
			})
			expect(JSON.stringify(deployed.resources)).not.toContain(
				'ssm:/stg/acme/DATABASE_URL',
			)
			expect(live.byId('NotifyOrder').args.environment).toEqual({
				EVENT_BUS_NAME: 'joao-acme-bus',
				FUNCTION_TIMEOUT_SECONDS: '90',
				IDEMPOTENCY_TABLE_NAME: 'joao-acme-idempotency-table',
			})
		})

		it('grants reading the stage’s own parameters, with SSM’s default key, only on a stage', () => {
			const deployed = runStack(renderGenerated(plan), {
				stage: 'stg',
			})
			const live = runStack(renderGenerated(plan), {
				dev: true,
				stage: 'joao',
			})
			const own = 'arn:aws:ssm:us-east-1:123456789012:parameter/stg/acme/*'

			expect(
				statementsOf(deployed).filter((statement) =>
					/^(ssm|kms):/.test(statement.Action[0]),
				),
			).toEqual([
				{
					Action: [
						'ssm:GetParameters',
					],
					Effect: 'Allow',
					Resource: [
						own,
					],
				},
				{
					Action: [
						'kms:Decrypt',
					],
					Condition: {
						'ForAnyValue:StringEquals': {
							'kms:ResourceAliases': 'alias/aws/ssm',
						},
						StringEquals: {
							'kms:ViaService': 'ssm.us-east-1.amazonaws.com',
						},
						StringLike: {
							'kms:EncryptionContext:PARAMETER_ARN': own,
						},
					},
					Effect: 'Allow',
					Resource: [
						'arn:aws:kms:us-east-1:123456789012:key/*',
					],
				},
			])
			expect(actionsOf(live).join()).not.toMatch(/ssm:|kms:/)
		})

		it('renders nothing about secrets when the plan has none', () => {
			const source = renderGenerated({
				...plan,
				secretKeys: [],
			})
			const run = runStack(source, {
				stage: 'stg',
			})

			expect(source).not.toMatch(/SECRET/)
			expect(actionsOf(run).join()).not.toMatch(/ssm:|kms:/)
		})

		it('keeps the functions out of the VPC, and only then grants the Live connection', () => {
			const deployed = runStack(renderGenerated(plan), {
				stage: 'stg',
			})
			const live = runStack(renderGenerated(plan), {
				dev: true,
				stage: 'joao',
			})

			expect(deployed.byId('NotifyOrder').args.vpc).toEqual({
				privateSubnets: [
					'subnet-a',
					'subnet-b',
				],
				securityGroups: [
					'subnet-a',
					'subnet-b',
				],
			})
			expect(live.byId('NotifyOrder').args.vpc).toBeUndefined()
			expect(actionsOf(deployed)).toContain('ec2:CreateNetworkInterface')
			expect(actionsOf(deployed)).not.toContain('appsync:EventConnect')
			expect(actionsOf(live)).not.toContain('ec2:CreateNetworkInterface')
			expect(actionsOf(live)).toEqual(
				expect.arrayContaining([
					'appsync:EventConnect',
					'appsync:EventPublish',
					'appsync:EventSubscribe',
				]),
			)
		})
	})

	describe('handlers', () => {
		it('subscribes an eventbridge handler to the bus, its failures to the DLQ', () => {
			const run = runStack(renderGenerated(planOf(busHandler)), {
				stage: 'dev',
			})
			const rule = run.byId('NotifyOrderRule')

			expect(rule.args.pattern).toEqual(busHandler.pattern)
			expect(rule.args.target).toBe('NotifyOrder')
			expect(run.byId('NotifyOrder').args.retries).toBe(2)
			expect(run.byId('NotifyOrder').args.eventInvokeConfig).toEqual({
				destinationConfig: {
					onFailure: {
						destination: 'arn:sst:Queue:dev-acme-ord-notify-order-dlq',
					},
				},
			})
		})

		it('lists every event of a multi-event handler in one rule, one queue, one function', () => {
			const run = runStack(renderGenerated(planOf(emailHandler)), {
				stage: 'dev',
			})

			expect(run.of('sst:BusQueueSubscription')).toHaveLength(1)
			expect(run.byId('SendEmailHandlerRule').args).toMatchObject({
				name: 'dev-acme-eml-email-rule',
				pattern: {
					detailType: [
						'iam.code_requested',
						'iam.member_invited',
						'iam.user_signed_up',
					],
				},
				target: 'SendEmailHandlerQueue',
			})
			expect(physicalNames(run.of('sst:Queue'))).toEqual([
				'dev-acme-eml-email-dlq',
				'dev-acme-eml-email-q',
			])
			expect(run.of('sst:Function')).toHaveLength(1)
		})

		it('gives each function its own timeout, which bounds the in-flight claim of its deliveries', () => {
			const run = runStack(renderGenerated(planOf(busHandler, queueHandler)), {
				stage: 'dev',
			})

			expect(run.byId('NotifyOrder').args.environment).toMatchObject({
				FUNCTION_TIMEOUT_SECONDS: '90',
			})
			expect(
				run.byId('ReserveStockQueueConsumer').args.environment,
			).toMatchObject({
				FUNCTION_TIMEOUT_SECONDS: '60',
			})
		})

		it('keeps on a stage the visibility the plan derived (6× the function timeout), not the emulator’s shorter one', () => {
			const run = runStack(
				renderGenerated(
					planOf({
						...queueHandler,
						function: {
							...queueHandler.function,
							timeout: '90 seconds',
						},
						queue: {
							...queueHandler.queue,
							visibilityTimeout: '540 seconds',
						},
					}),
				),
				{
					stage: 'dev',
				},
			)

			expect(run.byId('ReserveStockQueue').args.visibilityTimeout).toBe(
				'540 seconds',
			)
		})

		it('retains every queue and DLQ, the DLQ for 14 days', () => {
			const run = runStack(renderGenerated(planOf(queueHandler)), {
				stage: 'dev',
			})

			expect(run.byId('ReserveStockDlq')).toMatchObject({
				args: {
					messageRetentionSeconds: 1209600,
				},
				retainOnDelete: true,
			})
			expect(run.byId('ReserveStockQueue')).toMatchObject({
				args: {
					dlq: {
						queue: 'arn:sst:Queue:dev-acme-ord-reserve-stock-dlq',
						retry: 3,
					},
					visibilityTimeout: '360 seconds',
				},
				retainOnDelete: true,
			})
			expect(run.byId('ReserveStockQueueMapping').args).toMatchObject({
				batch: {
					partialResponses: true,
					size: 10,
				},
			})
		})

		it('renders batch.window and the maximum concurrency only when set', () => {
			const plain = runStack(renderGenerated(planOf(queueHandler)), {
				stage: 'dev',
			}).byId('ReserveStockQueueMapping').args
			const tuned = runStack(
				renderGenerated(
					planOf({
						...queueHandler,
						queue: {
							...queueHandler.queue,
							batchWindow: '5 seconds',
							maxConcurrency: 4,
						},
					}),
				),
				{
					stage: 'dev',
				},
			).byId('ReserveStockQueueMapping').args

			expect(plain.scalingConfig).toBeUndefined()
			expect((plain.batch as Record<string, unknown>).window).toBeUndefined()
			expect(tuned.scalingConfig).toEqual({
				maximumConcurrency: 4,
			})
			expect((tuned.batch as Record<string, unknown>).window).toBe('5 seconds')
		})

		it('schedules a schedule handler with Scheduler, the envelope as its input', () => {
			const run = runStack(renderGenerated(planOf(scheduleHandler)), {
				stage: 'dev',
			})
			const [schedule] = run.of('aws:scheduler:Schedule')
			const target = schedule.args.target as {
				arn: string
				input: string
				retryPolicy: unknown
			}

			expect(schedule.args).toMatchObject({
				flexibleTimeWindow: {
					mode: 'OFF',
				},
				scheduleExpression: 'cron(0 3 * * ? *)',
				scheduleExpressionTimezone: 'America/Sao_Paulo',
			})
			expect(target.arn).toBe('arn:sst:Function:dev-acme-ord-nightly-fn')
			expect(target.retryPolicy).toEqual({
				maximumRetryAttempts: 0,
			})
			expect(JSON.parse(target.input)).toEqual({
				detail: {
					kind: 'nightly',
				},
				'detail-type': 'Scheduled Event',
				id: '<aws.scheduler.execution-id>',
				source: 'aws.scheduler',
				time: '<aws.scheduler.scheduled-time>',
			})
			expect(
				runStack(
					renderGenerated(
						planOf({
							...scheduleHandler,
							timezone: undefined,
						}),
					),
					{
						stage: 'dev',
					},
				).of('aws:scheduler:Schedule')[0].args.scheduleExpressionTimezone,
			).toBeUndefined()
		})

		it('rules an S3 handler on the default bus, for the stage’s bucket only', () => {
			const run = runStack(
				renderGenerated({
					...planOf(s3Handler),
					bucket: 'files',
				}),
				{
					stage: 'dev',
				},
			)
			const rule = run.byId('ResizeAvatarRule')

			expect(rule.args.pattern).toEqual({
				detail: {
					bucket: {
						name: [
							expect.stringMatching(/^dev-acme-files-[0-9a-f]{6}-bucket$/),
						],
					},
					object: {
						key: [
							{
								wildcard: 'avatars/*.png',
							},
						],
					},
				},
				detailType: [
					'Object Created',
				],
				source: [
					'aws.s3',
				],
			})
			expect(run.byId('DefaultBus').args.name).toBe('default')
		})

		it('reads a stream through an event source mapping, its failures to the DLQ', () => {
			const run = runStack(renderGenerated(planOf(streamHandler)), {
				stage: 'dev',
			})

			expect(run.byId('IndexOrderStream').args).toMatchObject({
				batchSize: 100,
				bisectBatchOnFunctionError: true,
				destinationConfig: {
					onFailure: {
						destinationArn: 'arn:sst:Queue:dev-acme-ord-index-order-dlq',
					},
				},
				eventSourceArn: 'ssm:/dev/acme/STREAM_ORDER',
				filterCriteria: {
					filters: [
						{
							pattern: '{"eventName":["INSERT"]}',
						},
					],
				},
				functionName: 'arn:sst:Function:dev-acme-ord-index-order-fn',
				startingPosition: 'LATEST',
			})
		})

		it('versions a function with provisioned concurrency', () => {
			const run = runStack(
				renderGenerated(
					planOf({
						...busHandler,
						function: {
							...busHandler.function,
							concurrency: {
								provisioned: 2,
								reserved: 4,
							},
						},
					}),
				),
				{
					stage: 'dev',
				},
			)

			expect(run.byId('NotifyOrder').args.versioning).toBe(true)
		})
	})

	it('creates the idempotency table on demand with TTL, retained, and grants the role only its items', () => {
		const run = runStack(renderGenerated(planOf(busHandler)), {
			stage: 'dev',
		})
		const table = run.byId('Idempotency')

		expect(table.type).toBe('aws:dynamodb:Table')
		expect(table.args).toEqual({
			attributes: [
				{
					name: 'pk',
					type: 'S',
				},
			],
			billingMode: 'PAY_PER_REQUEST',
			hashKey: 'pk',
			name: 'dev-acme-idempotency-table',
			ttl: {
				attributeName: 'expires_at',
				enabled: true,
			},
		})
		const source = renderGenerated(planOf(busHandler))
		expect(source).toContain('retainOnDelete: true,\n  })\n')
		expect(source).toMatch(
			/'dynamodb:DeleteItem',\s+'dynamodb:GetItem',\s+'dynamodb:PutItem',\s+\],\s+Resource: \[\s+idempotency\.arn,\s+\]/,
		)
	})

	describe('adopting a retained idempotency table', () => {
		const createdWith = {
			attributes: [
				{
					name: 'pk',
					type: 'S',
				},
			],
			billingMode: 'PAY_PER_REQUEST',
			hashKey: 'pk',
			name: 'dev-acme-idempotency-table',
			ttl: {
				attributeName: 'expires_at',
				enabled: true,
			},
		}

		it('creates the table (no import) when the CLI asks for none', () => {
			const table = runStack(renderGenerated(planOf(busHandler)), {
				stage: 'dev',
			}).byId('Idempotency')

			expect(table.import).toBeUndefined()
			expect(table.retainOnDelete).toBe(true)
		})

		it('imports the existing table by its name, with the exact arguments it was created with, still retained', () => {
			const table = runStack(renderGenerated(planOf(busHandler)), {
				env: {
					[IDEMPOTENCY_TABLE_IMPORT_ENV]: 'dev-acme-idempotency-table',
				},
				stage: 'dev',
			}).byId('Idempotency')

			expect(table.import).toBe('dev-acme-idempotency-table')
			expect(table.retainOnDelete).toBe(true)
			// import fails on any input that differs from the live table: the
			// adopted table is declared exactly as a fresh one is created
			expect(table.args).toEqual(createdWith)
		})

		it("never imports another stage's table", () => {
			const table = runStack(renderGenerated(planOf(busHandler)), {
				env: {
					[IDEMPOTENCY_TABLE_IMPORT_ENV]: 'prd-acme-idempotency-table',
				},
				stage: 'dev',
			}).byId('Idempotency')

			expect(table.import).toBeUndefined()
			expect(table.args).toEqual(createdWith)
		})

		it('reads the switch from the environment, so the generated file stays the same for every stage', () => {
			const source = renderGenerated(planOf(busHandler))

			expect(source).toContain(
				`process.env.${IDEMPOTENCY_TABLE_IMPORT_ENV} === idempotencyTable`,
			)
			expect(source).not.toContain('prd-acme')
		})
	})

	it('returns the bus, and the bucket when there is one', () => {
		expect(
			runStack(renderGenerated(planOf(busHandler)), {
				stage: 'dev',
			}).output,
		).toEqual({
			bus: 'dev-acme-bus',
			idempotency: 'dev-acme-idempotency-table',
		})
		expect(
			runStack(
				renderGenerated({
					...planOf(busHandler),
					bucket: 'files',
				}),
				{
					stage: 'dev',
				},
			).output,
		).toEqual({
			bucket: expect.stringMatching(/^dev-acme-files-[0-9a-f]{6}-bucket$/),
			bus: 'dev-acme-bus',
			idempotency: 'dev-acme-idempotency-table',
		})
	})
})

describe('driftedBlocks', () => {
	const current = renderGenerated(
		planOf(busHandler, queueHandler, scheduleHandler),
	)

	it('is empty for identical renders', () => {
		expect(driftedBlocks(current, current)).toEqual([])
	})

	it('names only the handler whose block changed', () => {
		const next = renderGenerated(
			planOf(
				busHandler,
				{
					...queueHandler,
					queue: {
						...queueHandler.queue,
						maxReceive: 5,
					},
				} as PlannedHandler,
				scheduleHandler,
			),
		)

		expect(driftedBlocks(current, next)).toEqual([
			'ReserveStock',
		])
	})

	it('names added and removed handlers, sorted', () => {
		const previous = renderGenerated(planOf(scheduleHandler, busHandler))
		const next = renderGenerated(planOf(queueHandler, busHandler))

		// the policy lists the handlers' queues and DLQs: it changes with them
		expect(driftedBlocks(previous, next)).toEqual([
			'(role)',
			'Nightly',
			'ReserveStock',
		])
	})

	it('does not blame the previous block when a handler is appended', () => {
		const previous = renderGenerated(planOf(busHandler))
		const next = renderGenerated(planOf(busHandler, scheduleHandler))

		expect(driftedBlocks(previous, next)).toEqual([
			'(role)',
			'Nightly',
		])
	})

	it('reports changes outside handler blocks as (shared)', () => {
		const next = renderGenerated({
			...planOf(busHandler, queueHandler, scheduleHandler),
			envKeys: [
				'DATABASE_URL',
			],
		})

		expect(driftedBlocks(current, next)).toEqual([
			'(shared)',
		])
	})

	it('treats the closing return as shared, not part of the last block', () => {
		const next = current.replace('    bus: bus.name,', '    bus: bus.arn,')

		expect(driftedBlocks(current, next)).toEqual([
			'(shared)',
		])
	})

	it('reports a hand-edited file with no blocks as shared plus every handler', () => {
		expect(driftedBlocks('// old\n', current)).toEqual([
			'(role)',
			'(shared)',
			'Nightly',
			'NotifyOrder',
			'ReserveStock',
		])
	})
})

describe('renderConfig', () => {
	it('names the app, retains resources and imports the generated stack', () => {
		expect(GENERATED_FILE).toBe('sst.generated.ts')
		expect(
			renderConfig('acme'),
		).toBe(`/// <reference path="./.sst/platform/config.d.ts" />

export default $config({
  app(input) {
    return {
      home: 'aws',
      // \`-workers\` so another SST app in the monorepo never shares its stack
      name: 'acme-workers',
      // The tags @turystack/infra scopes a stage's deploy role by.
      providers: {
        aws: {
          defaultTags: {
            tags: {
              'turystack:project': 'acme',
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
    const { workers } = await import('./sst.generated')
    return workers()
  },
})
`)
	})
})
