import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InfraError } from '@/infra/infra.errors.js'
import {
	entryFileOf,
	eventPatternOf,
	formatRows,
	isRoleArnOf,
	LOCAL_VISIBILITY_MARGIN_SECONDS,
	type LocalAwsPort,
	localEntryName,
	localEnvironment,
	localHandlerString,
	localPlan,
	localTarget,
	provisionLocal,
	pruneLocal,
	ruleArnOf,
} from '@/infra/infra.local.js'
import type { InfraPlan, PlannedHandler } from '@/infra/infra.plan.js'

const LOCAL_ENV = {
	AWS_ACCESS_KEY_ID: 'test',
	AWS_ENDPOINT_URL: 'http://127.0.0.1:4566',
	AWS_SECRET_ACCESS_KEY: 'test',
}

describe('localTarget — the guard: only a local emulator, only its keys', () => {
	it.each([
		'http://127.0.0.1:4566',
		'http://localhost:38921',
		'http://[::1]:4566',
		'http://floci:4566',
		'https://localstack:4566/',
	])('accepts %s', (endpoint) => {
		const target = localTarget({
			...LOCAL_ENV,
			AWS_ENDPOINT_URL: endpoint,
		})
		expect(target.endpoint).toBe(new URL(endpoint).origin)
		expect(target.region).toBe('us-east-1')
	})

	it('takes the region from AWS_REGION, then AWS_DEFAULT_REGION', () => {
		expect(
			localTarget({
				...LOCAL_ENV,
				AWS_DEFAULT_REGION: 'eu-west-1',
			}).region,
		).toBe('eu-west-1')
		expect(
			localTarget({
				...LOCAL_ENV,
				AWS_DEFAULT_REGION: 'eu-west-1',
				AWS_REGION: 'sa-east-1',
			}).region,
		).toBe('sa-east-1')
	})

	it('refuses without AWS_ENDPOINT_URL — it never falls back to AWS', () => {
		expect(() =>
			localTarget({
				AWS_ACCESS_KEY_ID: 'test',
				AWS_SECRET_ACCESS_KEY: 'test',
			}),
		).toThrow(/needs AWS_ENDPOINT_URL/)
	})

	it.each([
		'https://events.us-east-1.amazonaws.com',
		'https://sqs.us-east-1.amazonaws.com',
		'http://10.0.0.5:4566',
		'http://192.168.1.10:4566',
		'http://floci.example.com:4566',
		'http://127.0.0.1.nip.io:4566',
	])('refuses the host of %s', (endpoint) => {
		expect(() =>
			localTarget({
				...LOCAL_ENV,
				AWS_ENDPOINT_URL: endpoint,
			}),
		).toThrow(/is not local/)
	})

	it.each([
		'not a url',
		'ftp://127.0.0.1:4566',
	])('refuses the endpoint %j', (endpoint) => {
		expect(() =>
			localTarget({
				...LOCAL_ENV,
				AWS_ENDPOINT_URL: endpoint,
			}),
		).toThrow(InfraError)
	})

	it.each([
		{
			AWS_ACCESS_KEY_ID: 'AKIAIOSFODNN7EXAMPLE',
			AWS_SECRET_ACCESS_KEY: 'test',
		},
		{
			AWS_ACCESS_KEY_ID: 'test',
			AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI',
		},
		{
			AWS_ACCESS_KEY_ID: undefined,
			AWS_SECRET_ACCESS_KEY: undefined,
		},
	])('refuses keys other than test/test (%o)', (keys) => {
		expect(() =>
			localTarget({
				...LOCAL_ENV,
				...keys,
			}),
		).toThrow(/needs the emulator keys/)
	})

	it.each([
		'AWS_PROFILE',
		'AWS_DEFAULT_PROFILE',
		'AWS_SESSION_TOKEN',
	])('refuses %s — a profile or a session is an account’s', (key) => {
		expect(() =>
			localTarget({
				...LOCAL_ENV,
				[key]: 'prod',
			}),
		).toThrow(new RegExp(`refuses ${key}`))
	})
})

function handler(
	overrides: Partial<PlannedHandler> & Pick<PlannedHandler, 'kind'>,
): PlannedHandler {
	return {
		domain: 'eml',
		function: {
			architecture: 'arm64',
			handler: 'dist/email/send-email.handler.handler',
			memory: '512 MB',
			timeout: '90 seconds',
		},
		id: 'SendEmailHandler',
		pattern: {
			detailType: [
				'turystack.email.requested',
			],
		},
		queue: {
			batchSize: 10,
			maxReceive: 4,
			visibilityTimeout: '540 seconds',
		},
		slug: 'send-email',
		...overrides,
	} as PlannedHandler
}

const isSecret = (key: string) => key !== 'EMAIL_FROM' && key !== 'BIG'

function planOf(
	handlers: PlannedHandler[],
	envKeys = [
		'DATABASE_URL',
		'EMAIL_FROM',
	],
): InfraPlan {
	return {
		envKeys,
		handlers,
		project: 'acme',
		role: false,
		secretKeys: [
			'DATABASE_URL',
		],
		vpc: false,
	}
}

describe('the bundle name and the handler string', () => {
	it('names the bundle <dom>-<handler>, so the handler string holds one dot', () => {
		const sendEmail = handler({
			kind: 'eventbridge-sqs',
		})
		const entry = localEntryName(sendEmail)
		expect(entry).toBe('eml-send-email')
		expect(localHandlerString(entry)).toBe('eml-send-email.handler')
		// the runtime takes the module name up to the first dot
		expect(localHandlerString(entry).split('.')[0]).toBe(entry)
	})

	it('bundles from the compiled entry the plan points at', () => {
		expect(
			entryFileOf(
				handler({
					kind: 'eventbridge-sqs',
				}),
			),
		).toBe('dist/email/send-email.handler.js')
	})

	it('spells the pattern as EventBridge does', () => {
		expect(
			JSON.parse(
				eventPatternOf({
					detailType: [
						'a.b',
					],
					source: [
						'acme',
					],
				}),
			),
		).toEqual({
			'detail-type': [
				'a.b',
			],
			source: [
				'acme',
			],
		})
	})

	it('derives a rule ARN from its bus ARN', () => {
		expect(
			ruleArnOf(
				'arn:aws:events:us-east-1:000000000000:event-bus/local-acme-bus',
				'local-acme-eml-send-email-rule',
			),
		).toBe(
			'arn:aws:events:us-east-1:000000000000:rule/local-acme-bus/local-acme-eml-send-email-rule',
		)
	})
})

describe('localPlan — the deployed stack as resources, by the deploy’s names', () => {
	it('gives an eventbridge-sqs handler its DLQ, queue, log group, function, rule and mapping', () => {
		const { resources, skipped } = localPlan(
			planOf([
				handler({
					kind: 'eventbridge-sqs',
				}),
			]),
			'local',
		)
		expect(skipped).toEqual([])
		expect(
			resources.map((resource) => `${resource.type} ${resource.name}`),
		).toEqual([
			'bus local-acme-bus',
			'role local-acme-workers-role',
			'table local-acme-idempotency-table',
			'dlq local-acme-eml-send-email-dlq',
			'queue local-acme-eml-send-email-q',
			'log-group /aws/lambda/local-acme-eml-send-email-fn',
			'function local-acme-eml-send-email-fn',
			'rule local-acme-eml-send-email-rule',
			'mapping local-acme-eml-send-email-fn',
		])
		expect(resources[2]).toEqual({
			name: 'local-acme-idempotency-table',
			partitionKey: 'pk',
			ttlAttribute: 'expires_at',
			type: 'table',
		})
		// no emulador, a visibilidade é o timeout da função + 10 s, não os 6× do stage
		expect(resources[4]).toMatchObject({
			dlq: 'local-acme-eml-send-email-dlq',
			maxReceive: 4,
			visibilityTimeoutSeconds: 90 + LOCAL_VISIBILITY_MARGIN_SECONDS,
		})
		expect(resources[6]).toMatchObject({
			entry: 'eml-send-email',
			entryFile: 'dist/email/send-email.handler.js',
			memoryMegabytes: 512,
			timeoutSeconds: 90,
		})
		expect(resources[6]).not.toHaveProperty('asyncDlq')
		expect(resources[7]).toMatchObject({
			pattern: '{"detail-type":["turystack.email.requested"]}',
			target: {
				kind: 'queue',
				name: 'local-acme-eml-send-email-q',
			},
		})
		expect(resources[8]).toMatchObject({
			batchSize: 10,
			queue: 'local-acme-eml-send-email-q',
		})
	})

	it('keeps the visibility a handler declared, on the emulator as on a stage', () => {
		const { resources } = localPlan(
			planOf([
				handler({
					kind: 'eventbridge-sqs',
					queue: {
						batchSize: 10,
						maxReceive: 4,
						visibilityTimeout: '1 hour',
						visibilityTimeoutDeclared: true,
					},
				} as Partial<PlannedHandler> & Pick<PlannedHandler, 'kind'>),
			]),
			'local',
		)

		expect(
			resources.find((resource) => resource.type === 'queue'),
		).toMatchObject({
			visibilityTimeoutSeconds: 3600,
		})
	})

	it('wires an eventbridge handler straight to its function, with an async DLQ', () => {
		const { resources } = localPlan(
			planOf([
				handler({
					domain: 'bil',
					id: 'NotifyHandler',
					kind: 'eventbridge',
					slug: 'notify',
				}),
			]),
			'local',
		)
		expect(
			resources.find((resource) => resource.type === 'function'),
		).toMatchObject({
			asyncDlq: 'local-acme-bil-notify-dlq',
			name: 'local-acme-bil-notify-direct-fn',
		})
		expect(
			resources.find((resource) => resource.type === 'rule'),
		).toMatchObject({
			target: {
				kind: 'function',
				name: 'local-acme-bil-notify-direct-fn',
			},
		})
		expect(resources.some((resource) => resource.type === 'queue')).toBe(false)
	})

	it('schedules a schedule handler with the envelope the AWS adapter reads', () => {
		const { resources } = localPlan(
			planOf([
				handler({
					domain: 'bil',
					id: 'ExpireHandler',
					kind: 'schedule',
					payload: {
						kind: 'daily',
					},
					schedule: 'rate(1 hour)',
					slug: 'expire',
					timezone: 'America/Sao_Paulo',
				} as Partial<PlannedHandler> & Pick<PlannedHandler, 'kind'>),
			]),
			'local',
		)
		const schedule = resources.find((resource) => resource.type === 'schedule')
		expect(schedule).toMatchObject({
			dlq: 'local-acme-bil-expire-dlq',
			expression: 'rate(1 hour)',
			function: 'local-acme-bil-expire-fn',
			name: 'local-acme-bil-expire-sch',
			timezone: 'America/Sao_Paulo',
		})
		expect(schedule && 'input' in schedule && schedule.input).toContain('daily')
	})

	it('leaves s3 and dynamodb-stream handlers to a stage, saying why', () => {
		const { resources, skipped } = localPlan(
			planOf([
				handler({
					id: 'AvatarHandler',
					kind: 's3',
					slug: 'avatar',
				}),
				handler({
					id: 'OrderStreamHandler',
					kind: 'dynamodb-stream',
					slug: 'order-stream',
				}),
			]),
			'local',
		)
		expect(resources.map((resource) => resource.type)).toEqual([
			'bus',
			'role',
			'table',
		])
		expect(skipped.map((item) => item.handler)).toEqual([
			'AvatarHandler',
			'OrderStreamHandler',
		])
	})
})

describe('localEnvironment — the env files, as the deploy filters them', () => {
	let directory: string

	beforeEach(() => {
		directory = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-local-'))
	})

	afterEach(() => {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	})

	it('merges the files in order, drops AWS_* and reserved keys, sets the bus', () => {
		const root = path.join(directory, '.env')
		const local = path.join(directory, 'docker.env')
		writeFileSync(
			root,
			'DATABASE_URL=postgres://127.0.0.1:5432/acme\nEMAIL_FROM=a@b.c\nAWS_ENDPOINT_URL=http://127.0.0.1:4566\nAWS_REGION=us-east-1\nEVENT_BUS_NAME=dev-acme-bus\nWORKERS_ROLE_ARN=arn\n',
		)
		writeFileSync(local, 'DATABASE_URL=postgres://postgres:5432/acme\n')
		const result = localEnvironment(
			planOf([]),
			'local',
			[
				root,
				local,
			],
			isSecret,
		)
		expect(result.secrets).toEqual({
			DATABASE_URL: 'postgres://postgres:5432/acme',
		})
		expect(result.environment).toEqual({
			EMAIL_FROM: 'a@b.c',
			EVENT_BUS_NAME: 'local-acme-bus',
			IDEMPOTENCY_TABLE_NAME: 'local-acme-idempotency-table',
		})
		expect(result.skipped).toEqual([
			'AWS_ENDPOINT_URL',
			'AWS_REGION',
			'WORKERS_ROLE_ARN',
		])
		expect(result.missing).toEqual([])
	})

	it('names the plan’s keys no file gives a value — names only', () => {
		const root = path.join(directory, '.env')
		writeFileSync(root, 'DATABASE_URL=postgres://secret@x/acme\n')
		const result = localEnvironment(
			planOf([]),
			'local',
			[
				root,
			],
			isSecret,
		)
		expect(result.missing).toEqual([
			'EMAIL_FROM',
		])
	})

	it('refuses an environment over Lambda’s 4 KB, as a stage would', () => {
		const root = path.join(directory, '.env')
		writeFileSync(root, `BIG=${'x'.repeat(5000)}\n`)
		expect(() =>
			localEnvironment(
				planOf(
					[],
					[
						'BIG',
					],
				),
				'local',
				[
					root,
				],
				isSecret,
			),
		).toThrow(/over Lambda's 4096/)
	})

	it('holds secrets past 4 KB together, refuses one over a standard parameter, never printing it', () => {
		const root = path.join(directory, '.env')
		writeFileSync(
			root,
			`KEY_ONE=${'s'.repeat(4096)}\nKEY_TWO=${'s'.repeat(4096)}\n`,
		)
		const read = () =>
			localEnvironment(
				planOf(
					[],
					[
						'KEY_ONE',
						'KEY_TWO',
					],
				),
				'local',
				[
					root,
				],
				isSecret,
			)
		expect(Object.keys(read().secrets)).toEqual([
			'KEY_ONE',
			'KEY_TWO',
		])
		writeFileSync(root, `KEY_ONE=${'s'.repeat(4097)}\n`)
		expect(read).toThrow(
			expect.objectContaining({
				details: [
					'KEY_ONE: 4097 bytes — split it, or store it compact',
				],
			}),
		)
	})

	it('leaves a secret with no value in the environment, empty: SSM holds no empty parameter', () => {
		const root = path.join(directory, '.env')
		writeFileSync(root, 'REDIS_URL=\n')
		const result = localEnvironment(
			planOf(
				[],
				[
					'REDIS_URL',
				],
			),
			'local',
			[
				root,
			],
			isSecret,
		)
		expect(result.secrets).toEqual({})
		expect(result.environment.REDIS_URL).toBe('')
	})

	it('gives a function only what the plan declares, as a stage does, and names the rest', () => {
		const root = path.join(directory, '.env')
		writeFileSync(
			root,
			'DATABASE_URL=x\nEMAIL_FROM=a@b.c\nTEST_DATABASE_URL=x\nPORT=3000\n',
		)
		const result = localEnvironment(
			planOf([]),
			'local',
			[
				root,
			],
			isSecret,
		)
		expect(Object.keys(result.secrets)).toEqual([
			'DATABASE_URL',
		])
		expect(result.environment).not.toHaveProperty('PORT')
		expect(result.undeclared).toEqual([
			'PORT',
			'TEST_DATABASE_URL',
		])
	})

	it('refuses an env file it cannot read', () => {
		expect(() =>
			localEnvironment(
				planOf([]),
				'local',
				[
					path.join(directory, 'missing.env'),
				],
				isSecret,
			),
		).toThrow(/Cannot read the env file/)
	})
})

/** A port that records each call and answers as an emulator with nothing yet. */
function fakePort(overrides: Partial<LocalAwsPort> = {}): LocalAwsPort & {
	calls: string[]
} {
	const calls: string[] = []
	const port: LocalAwsPort = {
		async ensureBus(name) {
			calls.push(`bus ${name}`)
			return {
				action: 'created',
				arn: `arn:aws:events:us-east-1:000000000000:event-bus/${name}`,
			}
		},
		async ensureFunction(input) {
			calls.push(`function ${input.name} ${input.handler} role=${input.role}`)
			return {
				action: 'created',
				arn: `arn:aws:lambda:us-east-1:000000000000:function:${input.name}`,
			}
		},
		async ensureLogGroup(name, owner) {
			calls.push(`log-group ${name} owner=${owner}`)
			return {
				action: 'created',
			}
		},
		async ensureMapping(input) {
			calls.push(`mapping ${input.function} ${input.queueArn}`)
			return {
				action: 'created',
				state: 'Enabled',
			}
		},
		async ensureParameter(name) {
			calls.push(`parameter ${name}`)
			return {
				action: 'created',
				version: 1,
			}
		},
		async ensureQueue(input) {
			calls.push(
				`queue ${input.name} owner=${input.owner}${input.sender ? ` sender=${input.sender}` : ''}`,
			)
			return {
				action: 'created',
				arn: `arn:aws:sqs:us-east-1:000000000000:${input.name}`,
				url: `http://floci:4566/000000000000/${input.name}`,
			}
		},
		async ensureRole(name) {
			calls.push(`role ${name}`)
			return {
				action: 'created',
				arn: `arn:aws:iam::000000000000:role/${name}`,
			}
		},
		async ensureRule(input) {
			calls.push(`rule ${input.name} → ${input.target.arn}`)
			return {
				action: 'created',
				arn: `arn:aws:events:us-east-1:000000000000:rule/${input.bus}/${input.name}`,
			}
		},
		async ensureSchedule(input) {
			calls.push(`schedule ${input.name} → ${input.functionArn}`)
			return {
				action: 'created',
			}
		},
		async ensureTable(input) {
			calls.push(
				`table ${input.name} key=${input.partitionKey} ttl=${input.ttlAttribute} owner=${input.owner}`,
			)
			return {
				action: 'created',
				arn: `arn:aws:dynamodb:us-east-1:000000000000:table/${input.name}`,
			}
		},
		async identity() {
			return {
				account: '000000000000',
				arn: 'arn:aws:iam::000000000000:root',
			}
		},
		async inventory() {
			return {
				functions: [],
				logGroups: [],
				queues: [],
				rules: [],
				schedules: [],
			}
		},
		async removeFunction(name) {
			calls.push(`remove function ${name}`)
		},
		async removeRule(_bus, name) {
			calls.push(`remove rule ${name}`)
		},
		async removeSchedule(name) {
			calls.push(`remove schedule ${name}`)
		},
		async updateCode(name) {
			calls.push(`code ${name}`)
			return {
				action: 'updated',
			}
		},
		...overrides,
	}
	return Object.assign(port, {
		calls,
	})
}

describe('provisionLocal — each resource in order, wired by what the previous returned', () => {
	it('creates the queue after its DLQ, the rule after its queue, the mapping last', async () => {
		const { resources } = localPlan(
			planOf([
				handler({
					kind: 'eventbridge-sqs',
				}),
			]),
			'local',
		)
		const port = fakePort()
		const rows = await provisionLocal({
			environment: {
				EVENT_BUS_NAME: 'local-acme-bus',
			},
			owner: 'local-acme',
			port,
			resources,
			secrets: {
				prefix: '/local/acme',
				values: {
					DATABASE_URL: 'postgres://secret',
				},
			},
			zips: new Map([
				[
					'local-acme-eml-send-email-fn',
					new Uint8Array([
						1,
					]),
				],
			]),
		})
		expect(port.calls).toEqual([
			'parameter /local/acme/DATABASE_URL',
			'bus local-acme-bus',
			'role local-acme-workers-role',
			'table local-acme-idempotency-table key=pk ttl=expires_at owner=local-acme',
			'queue local-acme-eml-send-email-dlq owner=local-acme',
			'queue local-acme-eml-send-email-q owner=local-acme sender=arn:aws:events:us-east-1:000000000000:rule/local-acme-bus/local-acme-eml-send-email-rule',
			'log-group /aws/lambda/local-acme-eml-send-email-fn owner=local-acme',
			'function local-acme-eml-send-email-fn eml-send-email.handler role=arn:aws:iam::000000000000:role/local-acme-workers-role',
			'rule local-acme-eml-send-email-rule → arn:aws:sqs:us-east-1:000000000000:local-acme-eml-send-email-q',
			'mapping local-acme-eml-send-email-fn arn:aws:sqs:us-east-1:000000000000:local-acme-eml-send-email-q',
		])
		expect(rows.every((row) => row.action === 'created')).toBe(true)
		expect(formatRows(rows).join('\n')).not.toContain('postgres://')
		expect(formatRows(rows)[0]).toMatch(/^TYPE\s+NAME\s+RUN\s+DETAIL$/)
	})

	it('hands an async function its DLQ and a schedule its function', async () => {
		const { resources } = localPlan(
			planOf([
				handler({
					domain: 'bil',
					id: 'ExpireHandler',
					kind: 'schedule',
					payload: {},
					schedule: 'rate(1 hour)',
					slug: 'expire',
				} as Partial<PlannedHandler> & Pick<PlannedHandler, 'kind'>),
			]),
			'local',
		)
		const ensureFunction = vi.fn(fakePort().ensureFunction)
		const port = fakePort({
			ensureFunction,
		})
		await provisionLocal({
			environment: {},
			owner: 'local-acme',
			port,
			resources,
			secrets: {
				prefix: '/local/acme',
				values: {
					DATABASE_URL: 'postgres://secret',
				},
			},
			zips: new Map([
				[
					'local-acme-bil-expire-fn',
					new Uint8Array(),
				],
			]),
		})
		expect(ensureFunction.mock.calls[0][0].environment).toEqual({
			FUNCTION_TIMEOUT_SECONDS: '90',
			SECRETS_NAMES: 'DATABASE_URL',
			SECRETS_PREFIX: '/local/acme',
			SECRETS_REVISION: '1',
		})
		expect(ensureFunction.mock.calls[0][0].asyncFailure).toEqual({
			destination:
				'arn:aws:sqs:us-east-1:000000000000:local-acme-bil-expire-dlq',
			retries: 2,
		})
		expect(port.calls.at(-1)).toBe(
			'schedule local-acme-bil-expire-sch → arn:aws:lambda:us-east-1:000000000000:function:local-acme-bil-expire-fn',
		)
	})

	it('refuses a function with no bundle', async () => {
		const { resources } = localPlan(
			planOf([
				handler({
					kind: 'eventbridge-sqs',
				}),
			]),
			'local',
		)
		await expect(
			provisionLocal({
				environment: {},
				owner: 'local-acme',
				port: fakePort(),
				resources,
				secrets: {
					prefix: '/local/acme',
					values: {},
				},
				zips: new Map(),
			}),
		).rejects.toThrow(/no bundle was built/)
	})
})

describe('pruneLocal — what the plan no longer has, and only this project’s', () => {
	const ROLE = 'arn:aws:iam::000000000000:role/local-acme-workers-role'

	it('removes acting resources, keeps queues and logs as orphans, never leaves the prefix', async () => {
		const { resources } = localPlan(
			planOf([
				handler({
					kind: 'eventbridge-sqs',
				}),
			]),
			'local',
		)
		const port = fakePort({
			inventory: async () => ({
				functions: [
					{
						name: 'local-acme-eml-send-email-fn',
						role: ROLE,
					},
					{
						name: 'local-acme-workers-send-email-fn',
						role: ROLE,
					},
				],
				logGroups: [
					{
						name: '/aws/lambda/local-acme-eml-send-email-fn',
						owner: 'local-acme',
					},
					{
						name: '/aws/lambda/local-acme-workers-send-email-fn',
						owner: 'local-acme',
					},
				],
				queues: [
					{
						name: 'local-acme-eml-send-email-q',
						owner: 'local-acme',
					},
					{
						name: 'local-acme-eml-send-email-dlq',
						owner: 'local-acme',
					},
					{
						name: 'local-acme-workers-send-email-queue',
						owner: 'local-acme',
					},
					{
						name: 'local-acme-workers-send-email-dlq',
						owner: 'local-acme',
					},
				],
				rules: [
					'local-acme-eml-send-email-rule',
					'local-acme-workers-send-email-rule',
				],
				schedules: [
					{
						name: 'local-acme-eml-old-sch',
						role: ROLE,
					},
				],
			}),
		})
		const rows = await pruneLocal({
			owner: 'local-acme',
			port,
			prefix: 'local-acme-',
			resources,
		})
		expect(port.calls).toEqual([
			'remove rule local-acme-workers-send-email-rule',
			'remove schedule local-acme-eml-old-sch',
			'remove function local-acme-workers-send-email-fn',
		])
		expect(rows.map((row) => `${row.action} ${row.type} ${row.name}`)).toEqual([
			'removed rule local-acme-workers-send-email-rule',
			'removed schedule local-acme-eml-old-sch',
			'removed function local-acme-workers-send-email-fn',
			'orphan queue local-acme-workers-send-email-queue',
			'orphan dlq local-acme-workers-send-email-dlq',
			'orphan log-group /aws/lambda/local-acme-workers-send-email-fn',
		])
	})

	it.each([
		[
			'bike-pro, whose next segment is one of bike’s domain codes',
			'local-bike-pro-',
		],
		[
			'bike-workers, whose next segment is the legacy middle',
			'local-bike-workers-',
		],
		[
			'bike-eml, whose next segment is bike’s own code',
			'local-bike-eml-',
		],
	])(
		'never removes another project under the prefix — %s',
		async (_label, other) => {
			const { resources } = localPlan(
				{
					...planOf([
						handler({
							kind: 'eventbridge-sqs',
						}),
					]),
					project: 'bike',
				},
				'local',
			)
			const otherProject = other.replace(/-$/, '')
			const otherRole = `arn:aws:iam::000000000000:role/${otherProject}-workers-role`
			const port = fakePort({
				inventory: async () => ({
					functions: [
						{
							name: `${other}eml-send-email-fn`,
							role: otherRole,
						},
						{
							name: `${other}pro-charge-fn`,
							role: otherRole,
						},
						{
							name: 'local-bike-eml-gone-fn',
							role: 'arn:aws:iam::000000000000:role/local-bike-workers-role',
						},
					],
					logGroups: [
						{
							name: `/aws/lambda/${other}eml-send-email-fn`,
							owner: otherProject,
						},
					],
					queues: [
						{
							name: `${other}eml-send-email-q`,
							owner: otherProject,
						},
						{
							name: `${other}eml-send-email-dlq`,
						},
					],
					rules: [],
					schedules: [
						{
							name: `${other}eml-charge-sch`,
							role: otherRole,
						},
					],
				}),
			})
			const rows = await pruneLocal({
				owner: 'local-bike',
				port,
				prefix: 'local-bike-',
				resources,
			})
			expect(port.calls).toEqual([
				'remove function local-bike-eml-gone-fn',
			])
			expect(
				rows
					.filter((row) => row.action === 'orphan')
					.map((row) => `${row.type} ${row.name}`)
					.sort(),
			).toEqual(
				[
					`function ${other}eml-send-email-fn`,
					`function ${other}pro-charge-fn`,
					`log-group /aws/lambda/${other}eml-send-email-fn`,
					`queue ${other}eml-send-email-dlq`,
					`queue ${other}eml-send-email-q`,
					`schedule ${other}eml-charge-sch`,
				].sort(),
			)
			expect(
				rows.every(
					(row) =>
						row.action === 'removed' || /another project/.test(row.detail),
				),
			).toBe(true)
		},
	)

	it('reads a role by its exact name, never a prefix of another', () => {
		expect(
			isRoleArnOf(
				'arn:aws:iam::000000000000:role/local-bike-workers-role',
				'local-bike-workers-role',
			),
		).toBe(true)
		expect(
			isRoleArnOf(
				'arn:aws:iam::000000000000:role/local-bike-pro-workers-role',
				'local-bike-workers-role',
			),
		).toBe(false)
		expect(
			isRoleArnOf(
				'arn:aws:iam::000000000000:role/xlocal-bike-workers-role',
				'local-bike-workers-role',
			),
		).toBe(false)
		expect(isRoleArnOf(undefined, 'local-bike-workers-role')).toBe(false)
	})
})
