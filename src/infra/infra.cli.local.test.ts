import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import {
	type ConfigSchemaShape,
	defineConfigSchema,
} from '@turystack/nestjs-config'
import { clearConfigArchitecture } from '@turystack/nestjs-config/architecture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import {
	type CliDependencies,
	type LocalDependencies,
	runCli,
} from '@/infra/infra.cli.js'
import type { Esbuild } from '@/infra/infra.local.bundle.js'
import type { LocalAwsPort } from '@/infra/infra.local.js'
import { localLockPath } from '@/infra/infra.local.lock.js'
import {
	handlerMetadataRegistry,
	handlerRegistry,
	infraRegistry,
} from '@/workers/workers.decorator.js'

const DECORATOR = path.resolve(
	import.meta.dirname,
	'../workers/workers.decorator.ts',
)
const MODULE = path.resolve(import.meta.dirname, '../workers/workers.module.ts')

/** A compiled-looking entry applying the real decorator, as infra.cli.test.ts writes them. */
function entrySource(name: string) {
	return [
		`import { Handler } from ${JSON.stringify(DECORATOR)}`,
		`import { WorkersModule } from ${JSON.stringify(MODULE)}`,
		"WorkersModule.register({ adapter: 'aws', project: 'platform', infra: {} })",
		`class ${name} { async execute() {} }`,
		`Handler('eventbridge-sqs', ${JSON.stringify({
			event: {
				name: 'order.created',
				schema: {},
			},
		})}, {})(${name})`,
		'export const handler = async () => undefined',
	].join('\n')
}

const LOCAL_ENV = {
	AWS_ACCESS_KEY_ID: 'test',
	AWS_ENDPOINT_URL: 'http://127.0.0.1:4566',
	AWS_SECRET_ACCESS_KEY: 'test',
}

let root: string
let app: string
let saved: NodeJS.ProcessEnv
let logs: string[]
let errors: string[]
let run: ReturnType<typeof vi.fn<CliDependencies['run']>>
let calls: string[]
let functions: Parameters<LocalAwsPort['ensureFunction']>[0][]
let parameters: Map<string, string>
let onChange: (() => void) | undefined
let stop: () => void

function write(file: string, content: string) {
	mkdirSync(path.dirname(file), {
		recursive: true,
	})
	writeFileSync(file, content)
}

function fakePort(): LocalAwsPort {
	const created = {
		action: 'created' as const,
	}
	return {
		ensureBus: async (name) => ({
			...created,
			arn: `arn:aws:events:us-east-1:000000000000:event-bus/${name}`,
		}),
		ensureFunction: async (input) => {
			functions.push(input)
			calls.push(`function ${input.name}`)
			return {
				...created,
				arn: `arn:fn:${input.name}`,
			}
		},
		ensureLogGroup: async () => created,
		ensureMapping: async (input) => {
			calls.push(`mapping ${input.function}`)
			return {
				...created,
				state: 'Enabled',
			}
		},
		ensureParameter: async (name, value) => {
			calls.push(`parameter ${name}`)
			parameters.set(name, value)
			return {
				...created,
				version: 3,
			}
		},
		ensureQueue: async (input) => {
			calls.push(`queue ${input.name}`)
			return {
				...created,
				arn: `arn:q:${input.name}`,
				url: `http://floci/${input.name}`,
			}
		},
		ensureRole: async (name) => ({
			...created,
			arn: `arn:aws:iam::000000000000:role/${name}`,
		}),
		ensureRule: async (input) => {
			calls.push(`rule ${input.name}`)
			return {
				...created,
				arn: 'arn:rule',
			}
		},
		ensureSchedule: async () => created,
		ensureTable: async (input) => {
			calls.push(`table ${input.name}`)
			return {
				...created,
				arn: `arn:table:${input.name}`,
			}
		},
		identity: async () => ({
			account: '000000000000',
			arn: 'arn:aws:iam::000000000000:root',
		}),
		inventory: async () => ({
			functions: [
				'local-platform-ord-reserve-stock-fn',
				'local-platform-ord-old-fn',
			].map((name) => ({
				name,
				role: 'arn:aws:iam::000000000000:role/local-platform-workers-role',
			})),
			logGroups: [],
			queues: [],
			rules: [],
			schedules: [],
		}),
		removeFunction: async (name) => {
			calls.push(`remove ${name}`)
		},
		removeRule: async () => undefined,
		removeSchedule: async () => undefined,
		updateCode: async (name) => {
			calls.push(`code ${name}`)
			return {
				action: 'updated',
			}
		},
	}
}

const esbuild: Esbuild = {
	build: async (options) => {
		const entries = Object.entries(
			options.entryPoints as Record<string, string>,
		)

		return {
			errors: [],
			metafile: {
				inputs: {},
				outputs: Object.fromEntries(
					entries.map(([name, file]) => [
						`bundles/${name}.js`,
						{
							bytes: 0,
							entryPoint: file,
							inputs: {},
						},
					]),
				),
			},
			outputFiles: entries.map(([name, file]) => ({
				contents: Buffer.from(`// ${file}`),
				path: `/bundles/${name}.js`,
			})),
			warnings: [],
		}
	},
}

function dependencies(local: Partial<LocalDependencies> = {}): CliDependencies {
	return {
		aws: async () => {
			throw new Error('local never asks for an AWS account')
		},
		error: (line) => errors.push(line),
		local: {
			esbuild: async () => esbuild,
			lockDirectory: root,
			port: async () => fakePort(),
			untilStopped: async () => undefined,
			watch: (_directory, callback) => {
				onChange = callback
				return {
					close: () => undefined,
				}
			},
			...local,
		},
		log: (line) => logs.push(line),
		run,
		start: () => ({
			stop: () => undefined,
		}),
	}
}

beforeEach(() => {
	saved = {
		...process.env,
	}
	for (const key of Object.keys(process.env)) {
		if (key.startsWith('AWS_')) {
			delete process.env[key]
		}
	}
	root = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-local-cli-'))
	app = path.join(root, 'apps', 'workers')
	logs = []
	errors = []
	calls = []
	functions = []
	parameters = new Map()
	onChange = undefined
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
	infraRegistry.length = 0
	write(path.join(root, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n")
	write(
		path.join(root, 'package.json'),
		JSON.stringify({
			name: '@acme/platform',
			turystack: {
				domainCodes: {
					orders: 'ord',
				},
			},
		}),
	)
	write(
		path.join(root, '.env'),
		'DATABASE_URL=postgres://127.0.0.1:5432/platform\nAWS_REGION=us-east-1\nAWS_ENDPOINT_URL=http://127.0.0.1:4566\n',
	)
	write(
		path.join(app, 'docker.env'),
		'DATABASE_URL=postgres://postgres:5432/platform\nEMAIL_FROM=a@b.c\n',
	)
	write(
		path.join(app, 'dist', 'domains', 'orders', 'reserve-stock.handler.js'),
		entrySource('ReserveStock'),
	)
	// the catalogue that says which keys are secrets, as the app installs it
	mkdirSync(path.join(app, 'node_modules', '@turystack'), {
		recursive: true,
	})
	symlinkSync(
		path.resolve(
			import.meta.dirname,
			'../../node_modules/@turystack/nestjs-config',
		),
		path.join(app, 'node_modules', '@turystack', 'nestjs-config'),
	)
	clearConfigArchitecture()
	defineConfigSchema({
		DATABASE_URL: z.string(),
		EMAIL_FROM: z.string(),
	} as unknown as ConfigSchemaShape)
	run = vi.fn<CliDependencies['run']>(async () => 0)
})

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in saved)) {
			delete process.env[key]
		}
	}
	Object.assign(process.env, saved)
	rmSync(root, {
		force: true,
		recursive: true,
	})
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
	infraRegistry.length = 0
	clearConfigArchitecture()
})

function cli(argv: string[], local?: Partial<LocalDependencies>) {
	return runCli(argv, app, dependencies(local))
}

describe('nestjs-events local', () => {
	it('refuses before building anything when the endpoint is not local', async () => {
		Object.assign(process.env, LOCAL_ENV, {
			AWS_ENDPOINT_URL: 'https://events.us-east-1.amazonaws.com',
		})
		const port = vi.fn(async () => fakePort())
		const code = await cli(
			[
				'local',
				'--stage',
				'local',
			],
			{
				port,
			},
		)
		expect(code).toBe(1)
		expect(errors[0]).toMatch(/is not local/)
		expect(run).not.toHaveBeenCalled()
		expect(port).not.toHaveBeenCalled()
	})

	it('refuses a docker service name a search domain resolved to a public host, before building anything', async () => {
		Object.assign(process.env, LOCAL_ENV, {
			AWS_ENDPOINT_URL: 'http://floci:4566',
		})
		const port = vi.fn(async () => fakePort())
		const lookup = vi.fn(async () => [
			{
				address: '203.0.113.7',
				family: 4,
			},
		])
		const code = await cli(
			[
				'local',
				'--stage',
				'local',
			],
			{
				lookup,
				port,
			},
		)
		expect(code).toBe(1)
		expect(lookup).toHaveBeenCalledWith('floci')
		expect(errors[0]).toMatch(/resolves to 203\.0\.113\.7/)
		expect(run).not.toHaveBeenCalled()
		expect(port).not.toHaveBeenCalled()
	})

	it('provisions on a docker service name that resolves inside the docker network', async () => {
		Object.assign(process.env, LOCAL_ENV, {
			AWS_ENDPOINT_URL: 'http://floci:4566',
		})
		const port = vi.fn(async () => fakePort())
		const code = await cli(
			[
				'local',
				'--stage',
				'local',
				'--no-build',
			],
			{
				lookup: async () => [
					{
						address: '172.18.0.3',
						family: 4,
					},
				],
				port,
			},
		)
		expect(errors).toEqual([])
		expect(code).toBe(0)
		// the address checked is the one every client connects to
		expect(port).toHaveBeenCalledWith(
			{
				addresses: [
					{
						address: '172.18.0.3',
						family: 4,
					},
				],
				endpoint: 'http://floci:4566',
				region: 'us-east-1',
			},
			app,
		)
	})

	it('refuses the keys of an account', async () => {
		Object.assign(process.env, LOCAL_ENV, {
			AWS_SECRET_ACCESS_KEY: 'real',
		})
		expect(
			await cli([
				'local',
				'--stage',
				'local',
			]),
		).toBe(1)
		expect(errors[0]).toMatch(/needs the emulator keys/)
	})

	it.each([
		'dev',
		'stg',
		'prd',
	])('refuses the deploy stage %s', async (stage) => {
		Object.assign(process.env, LOCAL_ENV)
		expect(
			await cli([
				'local',
				'--stage',
				stage,
				'--no-build',
			]),
		).toBe(1)
		expect(errors[0]).toMatch(/stage of its own/)
	})

	it('provisions the plan with the deploy’s names, bundles <dom>-<handler>.mjs, prunes, prints the table', async () => {
		Object.assign(process.env, LOCAL_ENV)
		const code = await cli([
			'local',
			'--stage',
			'local',
			'--no-build',
			'--env-file',
			'../../.env',
			'--env-file',
			'docker.env',
		])
		expect(errors).toEqual([])
		expect(code).toBe(0)
		expect(calls).toEqual([
			'parameter /local/platform/DATABASE_URL',
			'table local-platform-idempotency-table',
			'queue local-platform-ord-reserve-stock-dlq',
			'queue local-platform-ord-reserve-stock-q',
			'function local-platform-ord-reserve-stock-fn',
			'rule local-platform-ord-reserve-stock-rule',
			'mapping local-platform-ord-reserve-stock-fn',
			'remove local-platform-ord-old-fn',
		])
		const [fn] = functions
		expect(fn.handler).toBe('ord-reserve-stock.handler')
		expect(fn.runtime).toBe('nodejs24.x')
		expect(fn.environment).toEqual({
			EMAIL_FROM: 'a@b.c',
			EVENT_BUS_NAME: 'local-platform-bus',
			FUNCTION_TIMEOUT_SECONDS: '90',
			IDEMPOTENCY_TABLE_NAME: 'local-platform-idempotency-table',
			SECRETS_NAMES: 'DATABASE_URL',
			SECRETS_PREFIX: '/local/platform',
			SECRETS_REVISION: '3',
		})
		expect(Object.fromEntries(parameters)).toEqual({
			'/local/platform/DATABASE_URL': 'postgres://postgres:5432/platform',
		})
		// the zip holds the bundle under the module name the handler string loads
		const zip = Buffer.from(fn.zip)
		const nameLength = zip.readUInt16LE(26)
		expect(zip.subarray(30, 30 + nameLength).toString()).toBe(
			'ord-reserve-stock.mjs',
		)
		const content = zlib
			.inflateRawSync(
				zip.subarray(30 + nameLength, 30 + nameLength + zip.readUInt32LE(18)),
			)
			.toString()
		expect(content).toContain('dist/domains/orders/reserve-stock.handler.js')
		expect(logs).toContain(
			'→ local · stage local · http://127.0.0.1:4566 · us-east-1 · account 000000000000',
		)
		expect(logs.some((line) => /^TYPE\s+NAME\s+RUN\s+DETAIL$/.test(line))).toBe(
			true,
		)
		expect(logs.some((line) => line.includes('(values masked)'))).toBe(true)
		// every key the functions get is listed, its value masked
		expect(
			logs.some((line) => /^ {2}EMAIL_FROM {2,}•••• set$/.test(line)),
		).toBe(true)
		expect(logs).toContain(
			"  secret, read from the emulator's SSM on each function's cold start: DATABASE_URL",
		)
		expect(
			logs.some((line) => /^ {2}EVENT_BUS_NAME {2,}•••• set$/.test(line)),
		).toBe(true)
		expect(logs.join('\n')).not.toContain('postgres://')
		expect(
			logs.some((line) =>
				/function\s+local-platform-ord-old-fn\s+removed/.test(line),
			),
		).toBe(true)
	})

	it('builds first unless --no-build', async () => {
		Object.assign(process.env, LOCAL_ENV)
		write(
			path.join(app, 'package.json'),
			JSON.stringify({
				scripts: {
					build: 'tsc',
				},
			}),
		)
		run.mockImplementation(async () => {
			write(
				path.join(app, 'dist', 'domains', 'orders', 'reserve-stock.handler.js'),
				entrySource('ReserveStock'),
			)
			return 0
		})
		expect(
			await cli([
				'local',
				'--stage',
				'local',
			]),
		).toBe(0)
		expect(run).toHaveBeenCalledWith(
			'pnpm',
			[
				'run',
				'build',
			],
			expect.objectContaining({
				workingDirectory: app,
			}),
		)
	})

	it('--watch rebuilds on a change and updates the functions', async () => {
		Object.assign(process.env, LOCAL_ENV)
		let release: () => void = () => undefined
		const stopped = new Promise<void>((resolve) => {
			release = resolve
		})
		stop = release
		const done = cli(
			[
				'local',
				'--stage',
				'local',
				'--no-build',
				'--watch',
			],
			{
				untilStopped: () => stopped,
			},
		)
		await vi.waitFor(() => expect(onChange).toBeDefined())
		vi.useFakeTimers()
		onChange?.()
		await vi.advanceTimersByTimeAsync(400)
		vi.useRealTimers()
		await vi.waitFor(() =>
			expect(calls).toContain('code local-platform-ord-reserve-stock-fn'),
		)
		expect(run).toHaveBeenCalledTimes(1)
		stop()
		expect(await done).toBe(0)
	})
})

describe('nestjs-events local — one run per emulator', () => {
	it('refuses while another live run holds the emulator, before building or provisioning', async () => {
		Object.assign(process.env, LOCAL_ENV)
		const lock = localLockPath('http://127.0.0.1:4566', root)
		writeFileSync(
			lock,
			JSON.stringify({
				pid: process.ppid,
				startedAt: '2026-12-06T12:00:00.000Z',
				workingDirectory: '/elsewhere',
			}),
		)
		const port = vi.fn(async () => fakePort())
		const code = await cli(
			[
				'local',
				'--stage',
				'local',
			],
			{
				port,
			},
		)
		expect(code).toBe(1)
		expect(errors[0]).toMatch(
			new RegExp(
				`Another nestjs-events local is running .*pid ${process.ppid}`,
			),
		)
		expect(run).not.toHaveBeenCalled()
		expect(port).not.toHaveBeenCalled()
		// the other run's lock is left as it was
		expect(existsSync(lock)).toBe(true)
	})

	it('takes over a stale lock and releases its own when done', async () => {
		Object.assign(process.env, LOCAL_ENV)
		const lock = localLockPath('http://127.0.0.1:4566', root)
		writeFileSync(
			lock,
			JSON.stringify({
				pid: 2 ** 22 + 17,
				startedAt: '2026-12-06T12:00:00.000Z',
				workingDirectory: '/gone',
			}),
		)
		expect(
			await cli([
				'local',
				'--stage',
				'local',
				'--no-build',
			]),
		).toBe(0)
		expect(errors).toEqual([])
		expect(readdirSync(root).filter((name) => name.endsWith('.lock'))).toEqual(
			[],
		)
	})

	it('releases the lock when the run fails', async () => {
		Object.assign(process.env, LOCAL_ENV)
		const port = vi.fn(async () => {
			throw new Error('emulator down')
		})
		await expect(
			cli(
				[
					'local',
					'--stage',
					'local',
					'--no-build',
				],
				{
					port,
				},
			),
		).rejects.toThrow('emulator down')
		expect(existsSync(localLockPath('http://127.0.0.1:4566', root))).toBe(false)
	})
})

describe('the stages local and e2e are the emulator’s, never AWS’s', () => {
	it.each([
		[
			'deploy',
			'local',
		],
		[
			'diff',
			'local',
		],
		[
			'dev',
			'local',
		],
		[
			'deploy',
			'e2e',
		],
		[
			'diff',
			'e2e',
		],
		[
			'dev',
			'e2e',
		],
	])(
		'%s refuses --stage %s before building or asking for an account',
		async (command, stage) => {
			const aws = vi.fn()
			const code = await runCli(
				[
					command,
					'--stage',
					stage,
				],
				app,
				{
					...dependencies(),
					aws,
				},
			)
			expect(code).toBe(1)
			expect(errors[0]).toMatch(
				new RegExp(`${command} refuses the stage "${stage}"`),
			)
			expect(run).not.toHaveBeenCalled()
			expect(aws).not.toHaveBeenCalled()
		},
	)
})
