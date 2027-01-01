import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
	ARCHITECTURE_SCHEMA,
	architectureOf,
	registeredConfig,
	workersArchitecture,
	writeArchitecture,
} from '@/infra/infra.architecture.js'
import { InfraError } from '@/infra/infra.errors.js'
import { workersResourceName } from '@/infra/infra.names.js'
import type { InfraPlan, PlannedHandler } from '@/infra/infra.plan.js'

const fn = {
	architecture: 'arm64',
	handler: 'dist/x.handler.handler',
	memory: '512 MB',
	timeout: '90 seconds',
} as const

const handlers: PlannedHandler[] = [
	{
		domain: 'eml',
		function: fn,
		id: 'SendEmailHandler',
		kind: 'eventbridge-sqs',
		pattern: {
			detailType: [
				'email.requested',
			],
		},
		queue: {
			batchSize: 10,
			maxConcurrency: 5,
			maxReceive: 4,
			visibilityTimeout: '9 minutes',
		},
		slug: 'send-email',
	},
	{
		domain: 'bil',
		function: {
			...fn,
			memory: '1 GB',
			timeout: '5 minutes',
		},
		id: 'ExpireCheckoutSessionsHandler',
		kind: 'schedule',
		payload: {},
		schedule: 'cron(0 3 * * ? *)',
		slug: 'expire-checkout-sessions',
		timezone: 'America/Sao_Paulo',
	},
	{
		domain: 'iam',
		function: fn,
		id: 'AuditUserHandler',
		kind: 'eventbridge',
		pattern: {
			detailType: [
				'iam.user_created',
			],
			source: [
				'iam',
			],
		},
		slug: 'audit-user',
	},
	{
		batchSize: 100,
		changes: [
			'created',
		],
		domain: 'ord',
		function: fn,
		id: 'RelayOrderHandler',
		kind: 'dynamodb-stream',
		slug: 'relay-order',
		stream: 'STREAM_ORDER',
		table: 'order',
	},
	{
		domain: 'ord',
		events: [
			'Object Created',
		],
		function: fn,
		id: 'ScanUploadHandler',
		kind: 's3',
		path: 'uploads/',
		queue: {
			batchSize: 1,
			batchWindow: '5 seconds',
			maxReceive: 3,
			visibilityTimeout: '9 minutes',
		},
		slug: 'scan-upload',
		suffix: '.pdf',
	},
]

const plan: InfraPlan = {
	bucket: 'files',
	envKeys: [],
	handlers,
	project: 'acme',
	role: false,
	secretKeys: [],
	vpc: false,
}

describe('architectureOf', () => {
	const architecture = architectureOf(plan)

	it('names the bus and every handler resource per stage with the deploy name functions', () => {
		expect(architecture.schema).toBe(ARCHITECTURE_SCHEMA)
		expect(architecture.stages).toEqual([
			'local',
			'dev',
			'prd',
		])
		expect(architecture.bus).toEqual({
			dev: 'dev-acme-bus',
			local: 'local-acme-bus',
			prd: 'prd-acme-bus',
		})
		const email = architecture.handlers[0]
		expect(email.name).toBe('eml-send-email')
		for (const stage of architecture.stages) {
			expect(email.names[stage]).toEqual({
				dlq: workersResourceName(stage, 'acme', 'eml', 'send-email', 'dlq'),
				function: workersResourceName(stage, 'acme', 'eml', 'send-email', 'fn'),
				logGroup: `/aws/lambda/${stage}-acme-eml-send-email-fn`,
				queue: workersResourceName(stage, 'acme', 'eml', 'send-email', 'q'),
				rule: workersResourceName(stage, 'acme', 'eml', 'send-email', 'rule'),
			})
		}
	})

	it('describes an SQS handler: event trigger and the queue delivery in seconds', () => {
		const [email] = architecture.handlers
		expect(email.trigger).toEqual({
			detailTypes: [
				'email.requested',
			],
			type: 'event',
		})
		expect(email.delivery).toEqual({
			batchSize: 10,
			maxConcurrency: 5,
			maxReceive: 4,
			type: 'queue',
			visibilityTimeoutSeconds: 540,
		})
		expect(email.function).toEqual({
			architecture: 'arm64',
			memoryMegabytes: 512,
			timeoutSeconds: 90,
		})
	})

	it('describes a schedule: its expression and timezone, a schedule name, no queue or rule', () => {
		const schedule = architecture.handlers[1]
		expect(schedule.trigger).toEqual({
			expression: 'cron(0 3 * * ? *)',
			timezone: 'America/Sao_Paulo',
			type: 'schedule',
		})
		expect(schedule.delivery).toEqual({
			retries: 2,
			type: 'async',
		})
		expect(schedule.function.memoryMegabytes).toBe(1024)
		expect(schedule.function.timeoutSeconds).toBe(300)
		expect(schedule.names.local).toEqual({
			dlq: 'local-acme-bil-expire-checkout-sessions-dlq',
			function: 'local-acme-bil-expire-checkout-sessions-fn',
			logGroup: '/aws/lambda/local-acme-bil-expire-checkout-sessions-fn',
			schedule: 'local-acme-bil-expire-checkout-sessions-sch',
		})
	})

	it('describes a direct EventBridge handler with its sources and a rule but no queue', () => {
		const direct = architecture.handlers[2]
		expect(direct.trigger).toEqual({
			detailTypes: [
				'iam.user_created',
			],
			sources: [
				'iam',
			],
			type: 'event',
		})
		expect(direct.names.dev.rule).toBe('dev-acme-iam-audit-user-direct-rule')
		expect(direct.names.dev.queue).toBeUndefined()
	})

	it('lists the tables whose streams are read and describes the stream handler', () => {
		expect(architecture.tables).toEqual([
			{
				handlers: [
					'RelayOrderHandler',
				],
				name: 'order',
				stream: 'STREAM_ORDER',
			},
		])
		const stream = architecture.handlers[3]
		expect(stream.trigger).toEqual({
			batchSize: 100,
			changes: [
				'created',
			],
			table: 'order',
			type: 'stream',
		})
		expect(stream.delivery).toEqual({
			maxRecordAgeSeconds: 3600,
			maxRetries: 3,
			type: 'stream',
		})
		expect(stream.names.local.rule).toBeUndefined()
	})

	it('describes an S3 handler with its path, suffix, queue and batch window', () => {
		const s3 = architecture.handlers[4]
		expect(s3.trigger).toEqual({
			events: [
				'Object Created',
			],
			path: 'uploads/',
			suffix: '.pdf',
			type: 's3',
		})
		expect(s3.delivery).toMatchObject({
			batchWindowSeconds: 5,
			type: 'queue',
		})
		expect(s3.names.prd.queue).toBe('prd-acme-ord-scan-upload-q')
		expect(architecture.bucket).toBe('files')
	})

	it('takes other stages and leaves the bucket out when the app has none', () => {
		const other = architectureOf(
			{
				...plan,
				bucket: undefined,
				handlers: [],
			},
			{
				stages: [
					'joao',
				],
			},
		)
		expect(other).toEqual({
			bus: {
				joao: 'joao-acme-bus',
			},
			handlers: [],
			project: 'acme',
			schema: ARCHITECTURE_SCHEMA,
			stages: [
				'joao',
			],
			tables: [],
		})
	})

	it('is plain JSON: a round trip changes nothing', () => {
		expect(JSON.parse(JSON.stringify(architecture))).toEqual(architecture)
	})
})

describe('registeredConfig', () => {
	it('refuses an app with no WorkersModule.register', () => {
		expect(() => registeredConfig([])).toThrow(InfraError)
	})

	it('refuses two different registrations', () => {
		expect(() =>
			registeredConfig([
				{
					project: 'a',
				},
				{
					project: 'b',
				},
			]),
		).toThrow(/differs between handlers/)
	})

	it('returns the shared one', () => {
		expect(
			registeredConfig([
				{
					project: 'a',
				},
				{
					project: 'a',
				},
			]),
		).toEqual({
			project: 'a',
		})
	})
})

describe('workersArchitecture and writeArchitecture', () => {
	let root: string | undefined

	afterEach(() => {
		if (root) {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	})

	it('plans the discovered handlers with the root domain codes and writes the JSON', async () => {
		root = mkdtempSync(path.join(tmpdir(), 'architecture-'))
		writeFileSync(
			path.join(root, 'package.json'),
			JSON.stringify({
				turystack: {
					domainCodes: {
						billing: 'bil',
					},
				},
			}),
		)
		const architecture = await workersArchitecture({
			appDir: path.join(root, 'apps/workers'),
			configs: [
				{
					project: 'acme',
				},
			],
			discover: async (appDir, outDir) => {
				expect(outDir).toBe('dist')
				expect(appDir).toBe(path.join(root ?? '', 'apps/workers'))
				return [
					{
						className: 'ExpireSessionsHandler',
						file: 'dist/domains/billing/expire-sessions.handler.js',
						metadata: {
							infra: {
								trigger: {
									schedule: 'rate(5 minutes)',
								},
							},
							source: 'schedule',
						},
					},
				] as never
			},
			root,
			stages: [
				'local',
			],
		})
		expect(architecture.handlers).toHaveLength(1)
		expect(architecture.handlers[0].names.local.schedule).toBe(
			'local-acme-bil-expire-sessions-sch',
		)

		const target = path.join(root, 'out/architecture.json')
		writeArchitecture(target, architecture)
		expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual(architecture)
		expect(readFileSync(target, 'utf8').endsWith('}\n')).toBe(true)
	})
})
