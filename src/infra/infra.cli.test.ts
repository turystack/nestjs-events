import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
	type ConfigSchemaShape,
	defineConfigSchema,
} from '@turystack/nestjs-config'
import { clearConfigArchitecture } from '@turystack/nestjs-config/architecture'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import type { AwsPort } from '@/infra/infra.aws.js'
import {
	type CliDependencies,
	runCli,
	watchCommandOf,
} from '@/infra/infra.cli.js'
import { UNSET_KEYS_ENV } from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'
import {
	handlerMetadataRegistry,
	handlerRegistry,
	infraRegistry,
} from '@/workers/workers.decorator.js'

/**
 * Same fixture approach as infra.discover.test.ts: compiled-looking entries
 * that apply the real decorator, imported from its absolute source path.
 */
const DECORATOR = path.resolve(
	import.meta.dirname,
	'../workers/workers.decorator.ts',
)

const MODULE = path.resolve(import.meta.dirname, '../workers/workers.module.ts')

/** What the entry's WorkersModule.register receives, or 'none' for no call. */
type RegisterWith =
	| {
			bucket?: string
			project: string
			role?: boolean
			vpc?: boolean
	  }
	| 'none'

const PLATFORM = {
	project: 'platform',
}

function registerCall(config: RegisterWith) {
	if (config === 'none') {
		return ''
	}
	const { project, ...infra } = config
	return `WorkersModule.register({ adapter: 'aws', project: ${JSON.stringify(project)}, infra: ${JSON.stringify(infra)} })`
}

function entrySource(
	name: string,
	source: string,
	options: unknown,
	infra: unknown,
	config: RegisterWith = PLATFORM,
): string {
	return [
		`import { Handler } from ${JSON.stringify(DECORATOR)}`,
		`import { WorkersModule } from ${JSON.stringify(MODULE)}`,
		registerCall(config),
		`class ${name} { async execute() {} }`,
		`Handler(${JSON.stringify(source)}, ${JSON.stringify(options)}, ${JSON.stringify(infra)})(${name})`,
		'export const handler = async () => undefined',
	].join('\n')
}

let root: string
let app: string
let env: NodeJS.ProcessEnv
let logs: string[]
let errors: string[]
let run: ReturnType<typeof vi.fn<CliDependencies['run']>>
let started: {
	command: string
	commandArguments: string[]
	stopped: boolean
	workingDirectory: string
}[]
let aws: ReturnType<typeof vi.fn<CliDependencies['aws']>>
let port: {
	identity: ReturnType<typeof vi.fn<AwsPort['identity']>>
	parameters: ReturnType<typeof vi.fn<AwsPort['parameters']>>
	tableExists: ReturnType<typeof vi.fn<AwsPort['tableExists']>>
}
let capture: ReturnType<typeof vi.fn<NonNullable<CliDependencies['capture']>>>

function write(file: string, content: string) {
	mkdirSync(path.dirname(file), {
		recursive: true,
	})
	writeFileSync(file, content)
}

/** What the workers' `config.schema.ts` declares, each name required. */
function declareSchema(...names: string[]) {
	clearConfigArchitecture()
	defineConfigSchema(
		Object.fromEntries(
			names.map((name) => [
				name,
				z.string(),
			]),
		) as unknown as ConfigSchemaShape,
	)
}

/** What `@turystack/infra` writes in SSM for the workers' role and network. */
function isInfraName(name: string) {
	return name.includes('/WORKERS_')
}

function fakeDependencies(): CliDependencies {
	return {
		aws,
		capture,
		error: (line) => errors.push(line),
		log: (line) => logs.push(line),
		run,
		start: (command, commandArguments, options) => {
			const entry = {
				command,
				commandArguments,
				stopped: false,
				workingDirectory: options.workingDirectory,
			}
			started.push(entry)
			return {
				stop: () => {
					entry.stopped = true
				},
			}
		},
	}
}

function cli(...argv: string[]) {
	return runCli(argv, app, fakeDependencies())
}

/** A hand-edited sst.config.ts that still names the app correctly. */
const MY_CONFIG =
	"// mine\nexport default $config({ app: () => ({ name: 'platform-workers' }) })\n"

const SST_BIN = () => path.join(app, 'node_modules', '.bin', 'sst')

beforeEach(() => {
	env = {
		...process.env,
	}
	root = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-cli-'))
	app = path.join(root, 'apps', 'workers')
	logs = []
	errors = []
	started = []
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
	declareSchema('DATABASE_URL', 'AWS_REGION', 'EVENT_BUS_NAME')
	write(
		path.join(app, 'dist', 'domains', 'orders', 'reserve.handler.js'),
		entrySource(
			'ReserveStock',
			'eventbridge-sqs',
			{
				event: {
					name: 'order.created',
					schema: {},
				},
			},
			{
				queue: {
					maxConcurrency: 5,
				},
			},
		),
	)
	write(
		path.join(app, 'dist', 'domains', 'orders', 'nightly.handler.js'),
		entrySource(
			'Nightly',
			'schedule',
			{},
			{
				trigger: {
					schedule: 'cron(0 3 * * ? *)',
				},
			},
		),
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

	run = vi.fn<CliDependencies['run']>(async () => 0)
	port = {
		identity: vi.fn<AwsPort['identity']>(async () => ({
			account: '123456789012',
			arn: 'arn:aws:iam::123456789012:user/dev',
			region: 'us-east-1',
		})),
		parameters: vi.fn<AwsPort['parameters']>(async (names) => ({
			missing: names.filter(isInfraName),
			values: Object.fromEntries(
				names
					.filter((name) => !isInfraName(name))
					.map((name) => [
						name,
						'value',
					]),
			),
		})),
		tableExists: vi.fn<AwsPort['tableExists']>(async () => false),
	}
	capture = vi.fn<NonNullable<CliDependencies['capture']>>(async () => {
		throw new Error('sst state export is only run when the table exists')
	})
	aws = vi.fn<CliDependencies['aws']>(async () => port)
})

afterEach(() => {
	for (const key of Object.keys(process.env)) {
		if (!(key in env)) {
			delete process.env[key]
		}
	}
	Object.assign(process.env, env)
	rmSync(root, {
		force: true,
		recursive: true,
	})
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
	infraRegistry.length = 0
	clearConfigArchitecture()
})

function read(name: string) {
	return readFileSync(path.join(app, name), 'utf8')
}

describe('runCli', () => {
	describe('usage', () => {
		it('prints usage and exits 1 without a command', async () => {
			expect(await cli()).toBe(1)
			expect(logs[0]).toContain('Usage: nestjs-events <command> [options]')
		})

		it.each([
			[
				'help',
			],
			[
				'--help',
			],
			[
				'-h',
			],
			[
				'generate',
				'--help',
			],
		])('prints usage and exits 0 for %s', async (...argv) => {
			expect(await cli(...argv)).toBe(0)
			expect(logs[0]).toContain('Usage: nestjs-events')
			expect(run).not.toHaveBeenCalled()
		})

		it('rejects an unknown command', async () => {
			expect(await cli('launch')).toBe(1)
			expect(errors[0]).toContain('✗ Unknown command "launch"')
			expect(errors[0]).toContain('Usage: nestjs-events')
		})

		it('rejects an unknown option with usage', async () => {
			expect(await cli('generate', '--bogus')).toBe(1)
			expect(errors[0]).toContain("Unknown option '--bogus'")
			expect(errors[1]).toContain('Usage: nestjs-events')
		})

		it('rejects extra positionals', async () => {
			expect(await cli('generate', 'extra', 'more')).toBe(1)
			expect(errors[0]).toBe('Unexpected arguments: extra more')
		})
	})

	describe('size', () => {
		/** What esbuild would weigh of each entry: bytes by file. */
		let weights: Record<string, Record<string, number>>
		const builds: Record<string, unknown>[] = []

		const size = (...argv: string[]) =>
			runCli(
				[
					'size',
					'--no-build',
					...argv,
				],
				app,
				{
					...fakeDependencies(),
					local: {
						esbuild: async () => ({
							build: async (options) => {
								const entries = Object.entries(
									options.entryPoints as Record<string, string>,
								)

								builds.push(options)

								return {
									errors: [],
									metafile: {
										inputs: {},
										outputs: Object.fromEntries(
											entries.map(([name, file]) => {
												const inputs = weights[path.basename(file)]

												return [
													`bundles/${name}.js`,
													{
														bytes: Object.values(inputs).reduce(
															(a, b) => a + b,
															0,
														),
														entryPoint: file,
														inputs: Object.fromEntries(
															Object.entries(inputs).map(
																([input, bytesInOutput]) => [
																	input,
																	{
																		bytesInOutput,
																	},
																],
															),
														),
													},
												]
											}),
										),
									},
									outputFiles: entries.map(([name]) => ({
										contents: new Uint8Array(),
										path: `/bundles/${name}.js`,
									})),
									warnings: [],
								}
							},
						}),
					},
				},
			)

		beforeEach(() => {
			builds.length = 0
			weights = {
				'nightly.handler.js': {
					'dist/domains/orders/nightly.handler.js': 200_000,
					'node_modules/.pnpm/rxjs@7/node_modules/rxjs/index.js': 100_000,
				},
				'reserve.handler.js': {
					'../../node_modules/.pnpm/@nestjs+core@11/node_modules/@nestjs/core/a.js': 1_000_000,
					'../../node_modules/.pnpm/@nestjs+core@11/node_modules/@nestjs/core/b.js': 500_000,
					'dist/domains/orders/reserve.handler.js': 10_000,
				},
			}
		})

		it('weighs every function as the deploy builds it, the heaviest first, and writes nothing', async () => {
			expect(await size()).toBe(0)

			// The outbox warning comes first: this app has a DATABASE_URL alone.
			expect(logs.slice(1)).toEqual([
				'ord-reserve-stock  1.51 MB  (@nestjs/core 1.50 MB)',
				'ord-nightly  0.30 MB  (rxjs 0.10 MB)',
				'✓ 2 bundle(s), none over 8 MB',
			])
			expect(builds).toHaveLength(1)
			expect(builds[0]).toMatchObject({
				keepNames: true,
				minify: true,
			})
			expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(false)
		})

		it('fails over the limit, naming the function', async () => {
			expect(await size('--max-mb', '1')).toBe(1)

			expect(errors).toEqual([
				'✗ The workers’ bundles are too heavy',
				'  - ord-reserve-stock is 1.51 MB, over 1 MB — @nestjs/core 1.50 MB',
			])
		})

		it('fails when a function that only sends carries what renders an e-mail', async () => {
			weights['nightly.handler.js'][
				'node_modules/.pnpm/react-dom@19/node_modules/react-dom/server.js'
			] = 598_000

			expect(await size()).toBe(1)
			expect(errors[1]).toContain(
				'ord-nightly bundles react-dom — it only sends: import NotificationsSenderModule',
			)
			expect(await size('--allow-rendering', 'ord-nightly')).toBe(0)
		})

		it('refuses an exception for a function that is gone, and a limit that is no number', async () => {
			expect(await size('--allow-rendering', 'ord-renamed')).toBe(1)
			expect(errors[1]).toContain('ord-renamed names no function')
			expect(await size('--max-mb', 'big')).toBe(1)
			expect(errors[2]).toContain('--max-mb is a number')
		})
	})

	describe('generate', () => {
		it('writes sst.generated.ts and sst.config.ts', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)

			const generated = read('sst.generated.ts')
			expect(generated).toContain('// Generated by @turystack/nestjs-events')
			expect(generated).toContain(
				"const SECRET_KEYS = [\n  'DATABASE_URL',\n] as const",
			)
			expect(generated).toContain("const PROJECT = 'platform'")
			expect(generated).toContain(
				"bus.subscribeQueue('ReserveStock', reserveStockQueue, {",
			)
			expect(generated).toContain('          maximumConcurrency: 5,')
			expect(generated).toContain(
				"  new aws.scheduler.Schedule('NightlySchedule', {",
			)
			expect(generated).toContain("    name: name('ord', 'nightly', 'sch'),")
			expect(generated).toContain(
				"    handler: 'dist/domains/orders/nightly.handler.handler',",
			)
			expect(generated).toContain(
				"    handler: 'dist/domains/orders/reserve.handler.handler',",
			)
			expect(read('sst.config.ts')).toContain("      name: 'platform-workers',")

			expect(logs).toEqual([
				// the fixture names DATABASE_URL but resolves no pg: no relay, said aloud
				'⚠ the project has a database (DATABASE_URL) whose apps write the event outbox, but the workers app cannot deploy its relay — add @turystack/nestjs-database and pg to the workers app',
				'✓ wrote sst.generated.ts',
				'✓ wrote sst.config.ts',
				'✓ 2 handler(s): Nightly [schedule], ReserveStock [eventbridge-sqs]',
				"✓ 1 env key(s) from the workers' config schema",
				"  secret, read from SSM on each function's cold start: DATABASE_URL",
				"  EVENT_BUS_NAME comes from the stack's own resources, not SSM",
				'  skipped, reserved by Lambda: AWS_REGION',
			])
			expect(errors).toEqual([])
		})

		it('never overwrites an existing sst.config.ts', async () => {
			write(path.join(app, 'sst.config.ts'), MY_CONFIG)

			expect(await cli('generate', '--no-build')).toBe(0)

			expect(read('sst.config.ts')).toBe(MY_CONFIG)
			expect(logs).not.toContain('✓ wrote sst.config.ts')
			expect(logs).toContain('✓ wrote sst.generated.ts')
		})

		it('writes nothing when the files are already current', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			const first = read('sst.generated.ts')
			logs = []

			// Discovery imports each entry once per process (ES module cache);
			// a fresh module graph stands in for the second CLI process.
			vi.resetModules()
			expect(await cli('generate', '--no-build')).toBe(0)

			expect(read('sst.generated.ts')).toBe(first)
			expect(logs.filter((line) => line.includes('wrote'))).toEqual([])
		})

		it('--check exits 0 and writes nothing when fresh', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			logs = []
			vi.resetModules()

			expect(await cli('generate', '--no-build', '--check')).toBe(0)
			expect(logs.filter((line) => line.includes('wrote'))).toEqual([])
		})

		it('--check exits 1 and writes nothing when stale', async () => {
			write(path.join(app, 'sst.config.ts'), MY_CONFIG)
			write(path.join(app, 'sst.generated.ts'), '// old\n')

			expect(await cli('generate', '--no-build', '--check')).toBe(1)

			expect(read('sst.generated.ts')).toBe('// old\n')
			expect(errors[0]).toBe(
				'✗ sst.generated.ts ((role), (shared), Nightly, ReserveStock) out of date with the @Handler decorators or the config schema — run `nestjs-events generate`',
			)
			expect(logs.filter((line) => line.includes('wrote'))).toEqual([])
		})

		it('--check names the one handler that drifted', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			// Edit the committed file rather than the dist: Vite's transform
			// cache would keep serving the old entry within this process.
			const file = path.join(app, 'sst.generated.ts')
			writeFileSync(
				file,
				readFileSync(file, 'utf8').replace(
					"scheduleExpression: 'cron(0 3 * * ? *)'",
					"scheduleExpression: 'cron(0 4 * * ? *)'",
				),
			)
			vi.resetModules()

			expect(await cli('generate', '--no-build', '--check')).toBe(1)
			expect(errors).toEqual([
				'✗ sst.generated.ts (Nightly) out of date with the @Handler decorators or the config schema — run `nestjs-events generate`',
			])
		})

		it('--check reports both files in an app that has neither', async () => {
			expect(await cli('generate', '--no-build', '--check')).toBe(1)

			expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(false)
			expect(existsSync(path.join(app, 'sst.config.ts'))).toBe(false)
			expect(errors[0]).toBe(
				'✗ sst.generated.ts (missing), sst.config.ts (missing) out of date with the @Handler decorators or the config schema — run `nestjs-events generate`',
			)
		})

		it('runs the build script on a clean dist when the app has one', async () => {
			write(
				path.join(app, 'package.json'),
				JSON.stringify({
					scripts: {
						build: 'tsc',
					},
				}),
			)
			const reserve = path.join(
				app,
				'dist',
				'domains',
				'orders',
				'reserve.handler.js',
			)
			const nightly = path.join(
				app,
				'dist',
				'domains',
				'orders',
				'nightly.handler.js',
			)
			const sources = [
				reserve,
				nightly,
			].map((file) => [
				file,
				readFileSync(file, 'utf8'),
			])
			// a handler whose source was deleted: tsc would leave it behind
			const ghost = path.join(
				app,
				'dist',
				'domains',
				'orders',
				'ghost.handler.js',
			)
			write(ghost, 'export const handler = () => {}\n')
			// the fake build re-emits only the live entries, as tsc would
			run.mockImplementationOnce(async () => {
				expect(existsSync(ghost)).toBe(false)
				for (const [file, content] of sources) {
					write(file, content)
				}
				return 0
			})

			expect(await cli('generate')).toBe(0)
			expect(existsSync(ghost)).toBe(false)

			expect(run).toHaveBeenCalledTimes(1)
			expect(run).toHaveBeenCalledWith(
				'pnpm',
				[
					'run',
					'build',
				],
				{
					env: process.env,
					workingDirectory: app,
				},
			)
		})

		it('fails when the build fails, before writing anything', async () => {
			write(
				path.join(app, 'package.json'),
				JSON.stringify({
					scripts: {
						build: 'tsc',
					},
				}),
			)
			run.mockResolvedValueOnce(2)

			expect(await cli('generate')).toBe(1)

			expect(errors).toEqual([
				'✗ `pnpm run build` failed with exit code 2',
			])
			expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(false)
		})

		it('skips the build with --no-build', async () => {
			write(
				path.join(app, 'package.json'),
				JSON.stringify({
					scripts: {
						build: 'tsc',
					},
				}),
			)

			expect(await cli('generate', '--no-build')).toBe(0)
			expect(run).not.toHaveBeenCalled()
		})

		it('skips the build when the app has no package.json or no build script', async () => {
			expect(await cli('generate')).toBe(0)

			write(
				path.join(app, 'package.json'),
				JSON.stringify({
					scripts: {
						test: 'vitest',
					},
				}),
			)
			vi.resetModules()
			expect(await cli('generate')).toBe(0)

			expect(run).not.toHaveBeenCalled()
		})

		it('scans --out-dir', async () => {
			write(
				path.join(app, 'build', 'domains', 'orders', 'only.handler.js'),
				entrySource(
					'OnlyHandler',
					'eventbridge',
					{
						event: {
							name: 'order.paid',
							schema: {},
						},
					},
					{},
				),
			)

			expect(await cli('generate', '--no-build', '--out-dir', 'build')).toBe(0)
			expect(read('sst.generated.ts')).toContain(
				"bus.subscribe('OnlyHandler', {",
			)
		})

		it('reports invalid handler infrastructure with every detail', async () => {
			write(
				path.join(app, 'dist', 'domains', 'orders', 'bad.handler.js'),
				entrySource('Bad', 'SQS', {}, undefined),
			)

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors).toEqual([
				'✗ Invalid @Handler infrastructure',
				"  - Bad (dist/domains/orders/bad.handler.js): @Handler('SQS') has no generated infrastructure — workers deploys dynamodb-stream, eventbridge, eventbridge-sqs, s3 and schedule",
			])
		})

		it('fails outside a pnpm workspace', async () => {
			rmSync(path.join(root, 'pnpm-workspace.yaml'))

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors[0]).toContain('✗ No pnpm-workspace.yaml above')
		})

		it('fails when the workers declare no config schema', async () => {
			clearConfigArchitecture()

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors[0]).toMatch(/^✗ No config schema in the workers app/)
			expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(false)
		})

		it('fails when the workers app has no @turystack/nestjs-config', async () => {
			rmSync(path.join(app, 'node_modules', '@turystack', 'nestjs-config'))

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors[0]).toMatch(
				/^✗ @turystack\/nestjs-config is not installed in the workers app/,
			)
		})

		it('--check fails a file generated before the schema changed', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			declareSchema('DATABASE_URL', 'EMAIL_FROM')

			expect(await cli('generate', '--no-build', '--check')).toBe(1)
			expect(errors).toEqual([
				'✗ sst.generated.ts ((shared)) out of date with the @Handler decorators or the config schema — run `nestjs-events generate`',
			])
			expect(read('sst.generated.ts')).not.toContain('EMAIL_FROM')
		})

		it('names each handler by the domain code the root package.json declares', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			expect(read('sst.generated.ts')).toContain(
				"name('ord', 'reserve-stock', 'q')",
			)
		})

		it('refuses a handler whose domain declares no code', async () => {
			write(
				path.join(root, 'package.json'),
				JSON.stringify({
					name: '@acme/platform',
				}),
			)

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors.join('\n')).toContain(
				'Nightly (dist/domains/orders/nightly.handler.js): no domain code',
			)
		})

		it('no longer needs the root package.json’s name: the project comes from register', async () => {
			write(
				path.join(root, 'package.json'),
				JSON.stringify({
					turystack: {
						domainCodes: {
							orders: 'ord',
						},
					},
				}),
			)

			expect(await cli('generate', '--no-build')).toBe(0)
		})
	})

	describe('deploy and diff', () => {
		beforeEach(() => {
			write(SST_BIN(), '#!/bin/sh\n')
		})

		it('requires --stage', async () => {
			expect(await cli('deploy', '--no-build')).toBe(1)
			expect(errors[0]).toBe(
				'✗ --stage is required — the same infra deploys to whichever stage you name',
			)
			expect(aws).not.toHaveBeenCalled()
		})

		it.each([
			'Dev',
			'1dev',
			'dev_x',
			'dev.1',
			'dev-2',
			'christopher12',
		])('rejects stage %s', async (stage) => {
			expect(await cli('deploy', '--no-build', '--stage', stage)).toBe(1)
			expect(errors[0]).toBe(
				`✗ Stage "${stage}" must be at most 12 lowercase letters and digits, starting with a letter — no -, it separates the stage from the project in every name`,
			)
			expect(aws).not.toHaveBeenCalled()
		})

		it('rejects a stage that reads as a deploy stage', async () => {
			expect(await cli('deploy', '--no-build', '--stage', 'prod')).toBe(1)
			expect(errors[0]).toBe(
				'✗ Stage "prod" reads as a deploy stage — spell it dev, stg or prd, or pick your own name',
			)
		})

		it('runs preflight and hands over to sst deploy', async () => {
			expect(await cli('deploy', '--no-build', '--stage', 'dev2')).toBe(0)

			expect(aws).toHaveBeenCalledWith(undefined)
			expect(port.parameters).toHaveBeenCalledWith([
				'/dev2/platform/DATABASE_URL',
			])
			expect(logs).toContain(
				'→ stage dev2 · account 123456789012 · us-east-1 · arn:aws:iam::123456789012:user/dev',
			)
			expect(logs.at(-1)).toMatch(
				/^✓ 1 SSM value\(s\) present · environment ~\d+\/4096 bytes$/,
			)
			expect(run).toHaveBeenCalledTimes(1)
			expect(run).toHaveBeenCalledWith(
				SST_BIN(),
				[
					'deploy',
					'--stage',
					'dev2',
				],
				expect.objectContaining({
					workingDirectory: app,
				}),
			)
		})

		it('runs sst diff for diff', async () => {
			expect(await cli('diff', '--no-build', '--stage', 'dev')).toBe(0)

			expect(run).toHaveBeenCalledWith(
				SST_BIN(),
				[
					'diff',
					'--stage',
					'dev',
				],
				expect.anything(),
			)
		})

		it('returns the sst exit code', async () => {
			run.mockResolvedValueOnce(7)

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(7)
		})

		it('also writes the generated files before deploying', async () => {
			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(true)
		})

		it('stops with put-parameter hints when SSM keys are missing', async () => {
			declareSchema('DATABASE_URL', 'EMAIL_FROM', 'REDIS_URL', 'SECRET')
			port.parameters.mockResolvedValueOnce({
				missing: [
					'/dev/platform/EMAIL_FROM',
					'/dev/platform/REDIS_URL',
					'/dev/platform/SECRET',
				],
				values: {
					'/dev/platform/DATABASE_URL': 'x',
				},
			})

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)

			expect(errors).toEqual([
				'✗ 3 value(s) missing in SSM for stage dev',
				'  - /dev/platform/EMAIL_FROM — aws ssm put-parameter --tier Standard --type String --name /dev/platform/EMAIL_FROM --value <value>',
				'  - /dev/platform/REDIS_URL — aws ssm put-parameter --tier Standard --type SecureString --name /dev/platform/REDIS_URL --value <value>',
				'  - /dev/platform/SECRET — aws ssm put-parameter --tier Standard --type SecureString --name /dev/platform/SECRET --value <value>',
			])
			expect(run).not.toHaveBeenCalled()
		})

		it('stops when the environment exceeds 4096 bytes, listing the largest keys', async () => {
			declareSchema('API_URL', 'EMAIL_FROM', 'LOG_LEVEL', 'NODE_ENV', 'STAGE')
			port.parameters.mockImplementationOnce(async (names) => ({
				missing: [],
				values: Object.fromEntries(
					names.map((name) => {
						const isBig = name.endsWith('/EMAIL_FROM')

						return [
							name,
							isBig ? 'x'.repeat(3800) : 'v',
						]
					}),
				),
			}))

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)

			expect(errors[0]).toMatch(
				/^✗ Environment is ~\d+ bytes, over Lambda's 4096 \(256 kept for SST's own keys\)$/,
			)
			expect(errors.slice(1)).toEqual([
				'  - EMAIL_FROM: 3810 bytes',
				`  - IDEMPOTENCY_TABLE_NAME: ${'IDEMPOTENCY_TABLE_NAME'.length + 'dev-platform-idempotency-table'.length} bytes`,
				`  - EVENT_BUS_NAME: ${'EVENT_BUS_NAME'.length + 'dev-platform-bus'.length} bytes`,
				`  - FUNCTION_TIMEOUT_SECONDS: ${'FUNCTION_TIMEOUT_SECONDS'.length + '900'.length} bytes`,
				'  - LOG_LEVEL: 10 bytes',
			])
			expect(run).not.toHaveBeenCalled()
		})

		it('leaves the secrets out of the size: real keys past 4 KB deploy', async () => {
			declareSchema(
				'APNS_PRIVATE_KEY',
				'FCM_SERVICE_ACCOUNT',
				'PAYMENT_TOKEN',
				'WHATSAPP_ACCESS_TOKEN',
			)
			port.parameters.mockImplementationOnce(async (names) => ({
				missing: [],
				values: Object.fromEntries(
					names.map((name) => [
						name,
						'x'.repeat(2300),
					]),
				),
			}))

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(errors).toEqual([])
			expect(logs).toContain(
				"  secret, read from SSM on each function's cold start: APNS_PRIVATE_KEY, FCM_SERVICE_ACCOUNT, PAYMENT_TOKEN, WHATSAPP_ACCESS_TOKEN",
			)
		})

		it('refuses a value over a standard parameter, naming it and its size only', async () => {
			declareSchema('FCM_SERVICE_ACCOUNT')
			port.parameters.mockImplementationOnce(async ([name]) => ({
				missing: [],
				values: {
					[name]: 'k'.repeat(4097),
				},
			}))

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
			expect(errors).toEqual([
				'✗ 1 value(s) over the 4096 bytes of a standard SSM parameter for stage dev — the advanced tier is paid and never used',
				'  - /dev/platform/FCM_SERVICE_ACCOUNT: 4097 bytes — split it, or store it compact',
			])
			expect(run).not.toHaveBeenCalled()
		})

		it('accepts an environment exactly at the limit', async () => {
			declareSchema('EMAIL_FROM')
			// serialized: {"EVENT_BUS_NAME":"<bus>","IDEMPOTENCY_TABLE_NAME":"<table>","EMAIL_FROM":"<x…>"}
			const frame = JSON.stringify({
				EMAIL_FROM: '',
				EVENT_BUS_NAME: 'dev-platform-bus',
				FUNCTION_TIMEOUT_SECONDS: '900',
				IDEMPOTENCY_TABLE_NAME: 'dev-platform-idempotency-table',
			}).length
			const room = 4096 - 256 - frame
			port.parameters.mockImplementationOnce(async (names) => ({
				missing: [],
				values: {
					[names[0]]: 'x'.repeat(room),
				},
			}))

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(logs.at(-1)).toBe(
				'✓ 1 SSM value(s) present · environment ~4096/4096 bytes',
			)
		})

		it('asks SSM for no key Lambda reserves', async () => {
			declareSchema('AWS_REGION')

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(port.parameters).not.toHaveBeenCalledWith(
				expect.arrayContaining([
					'/dev/platform/AWS_REGION',
				]),
			)
			expect(logs.at(-1)).toMatch(/^✓ 0 SSM value\(s\) present/)
		})

		it('fails when sst is not installed in the app', async () => {
			rmSync(SST_BIN())

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
			expect(errors).toEqual([
				'✗ sst is not installed in the workers app — add it as a devDependency',
			])
			expect(run).not.toHaveBeenCalled()
		})

		it('passes --profile and --region to the SDK and to sst', async () => {
			delete process.env.AWS_PROFILE
			delete process.env.AWS_REGION

			expect(
				await cli(
					'deploy',
					'--no-build',
					'--stage',
					'dev',
					'--profile',
					'acme-dev',
					'--region',
					'sa-east-1',
				),
			).toBe(0)

			expect(aws).toHaveBeenCalledWith('sa-east-1')
			const [, , options] = run.mock.calls[0]
			expect(options.env.AWS_PROFILE).toBe('acme-dev')
			expect(options.env.AWS_REGION).toBe('sa-east-1')
		})

		it('leaves AWS_PROFILE and AWS_REGION alone without the flags', async () => {
			process.env.AWS_PROFILE = 'ambient'
			delete process.env.AWS_REGION

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

			const [, , options] = run.mock.calls[0]
			expect(options.env.AWS_PROFILE).toBe('ambient')
			expect(options.env.AWS_REGION).toBeUndefined()
		})

		it('lets a non-InfraError from the AWS port propagate', async () => {
			port.identity.mockRejectedValueOnce(new Error('boom'))

			await expect(
				cli('deploy', '--no-build', '--stage', 'dev'),
			).rejects.toThrow('boom')
		})

		describe('a retained idempotency table', () => {
			const TABLE = 'dev-platform-idempotency-table'
			const IMPORT = 'NESTJS_EVENTS_IMPORT_IDEMPOTENCY_TABLE'

			/** A state export as SST prints it: a Pulumi deployment. */
			function stateWith(resources: object[]) {
				return JSON.stringify({
					checkpoint: {
						latest: {
							resources,
						},
					},
					version: 3,
				})
			}

			function sstEnv() {
				const [, , options] = run.mock.calls[0]
				return options.env
			}

			it('creates it as usual when it does not exist: no state read, no import', async () => {
				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(port.tableExists).toHaveBeenCalledWith(TABLE)
				expect(capture).not.toHaveBeenCalled()
				expect(sstEnv()[IMPORT]).toBeUndefined()
			})

			it('adopts it when it exists and the state does not hold it (a removed stage)', async () => {
				port.tableExists.mockResolvedValueOnce(true)
				capture.mockResolvedValueOnce({
					code: 0,
					stdout: stateWith([
						{
							type: 'pulumi:pulumi:Stack',
							urn: 'urn:pulumi:dev::platform-workers::pulumi:pulumi:Stack::platform-workers-dev',
						},
					]),
				})

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(capture).toHaveBeenCalledWith(
					SST_BIN(),
					[
						'state',
						'export',
						'--stage',
						'dev',
					],
					expect.objectContaining({
						workingDirectory: app,
					}),
				)
				expect(sstEnv()[IMPORT]).toBe(TABLE)
				expect(logs).toContain(
					`✓ ${TABLE} exists but not in the stage's state (retained by a removed stage) — the deploy adopts it (import)`,
				)
				// the state read runs before sst deploy
				expect(capture.mock.invocationCallOrder[0]).toBeLessThan(
					run.mock.invocationCallOrder[0],
				)
			})

			it('adopts it for diff too, so the preview shows an import instead of a failing create', async () => {
				port.tableExists.mockResolvedValueOnce(true)
				capture.mockResolvedValueOnce({
					code: 0,
					stdout: stateWith([]),
				})

				expect(await cli('diff', '--no-build', '--stage', 'dev')).toBe(0)

				expect(run.mock.calls[0][1]).toEqual([
					'diff',
					'--stage',
					'dev',
				])
				expect(sstEnv()[IMPORT]).toBe(TABLE)
			})

			it('does not import a table the state already holds', async () => {
				port.tableExists.mockResolvedValueOnce(true)
				capture.mockResolvedValueOnce({
					code: 0,
					stdout: `| Exporting state\n${stateWith([
						{
							id: TABLE,
							type: 'aws:dynamodb/table:Table',
							urn: 'urn:pulumi:dev::platform-workers::aws:dynamodb/table:Table::Idempotency',
						},
					])}`,
				})

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(sstEnv()[IMPORT]).toBeUndefined()
				expect(logs.some((line) => line.includes('adopts it'))).toBe(false)
			})

			it("does not count another stage's table in the state as this one", async () => {
				port.tableExists.mockResolvedValueOnce(true)
				capture.mockResolvedValueOnce({
					code: 0,
					stdout: stateWith([
						{
							id: 'stg-platform-idempotency-table',
							type: 'aws:dynamodb/table:Table',
						},
					]),
				})

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(sstEnv()[IMPORT]).toBe(TABLE)
			})

			it.each([
				[
					'the export fails (no state for the stage)',
					{
						code: 1,
						stdout: '',
					},
				],
				[
					'the export is not JSON',
					{
						code: 0,
						stdout: 'no state',
					},
				],
			])('adopts it, with a warning, when %s', async (_case, output) => {
				port.tableExists.mockResolvedValueOnce(true)
				capture.mockResolvedValueOnce(output)

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(sstEnv()[IMPORT]).toBe(TABLE)
				expect(logs).toContain(
					`⚠ ${TABLE} exists and the stage's state could not be read (\`sst state export\` failed — a removed or new stage has none) — the deploy adopts it (import)`,
				)
			})

			it('never forwards an import the shell set: only the check decides', async () => {
				process.env[IMPORT] = TABLE

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

				expect(sstEnv()[IMPORT]).toBeUndefined()
			})

			it('stops before sst when the table cannot be checked', async () => {
				port.tableExists.mockRejectedValueOnce(
					new InfraError(
						`Could not check whether the DynamoDB table ${TABLE} exists — the credentials need dynamodb:DescribeTable on it`,
					),
				)

				expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)

				expect(run).not.toHaveBeenCalled()
				expect(errors[0]).toContain('dynamodb:DescribeTable')
			})
		})
	})

	describe('remove', () => {
		beforeEach(() => {
			write(SST_BIN(), '#!/bin/sh\n')
		})

		it('requires --stage', async () => {
			expect(await cli('remove', '--yes')).toBe(1)
			expect(errors[0]).toContain('--stage is required')
		})

		it('requires --yes', async () => {
			expect(await cli('remove', '--stage', 'dev')).toBe(1)
			expect(errors).toEqual([
				'✗ remove deletes the "dev" stack — run again with --yes to confirm',
			])
			expect(aws).not.toHaveBeenCalled()
			expect(run).not.toHaveBeenCalled()
		})

		it('logs the identity and runs sst remove without building', async () => {
			rmSync(path.join(app, 'dist'), {
				force: true,
				recursive: true,
			})

			expect(
				await cli('remove', '--stage', 'dev', '--yes', '--region', 'eu-west-1'),
			).toBe(0)

			expect(aws).toHaveBeenCalledWith('eu-west-1')
			expect(logs).toEqual([
				'Removing stage dev from account 123456789012 (us-east-1) as arn:aws:iam::123456789012:user/dev',
			])
			expect(run).toHaveBeenCalledTimes(1)
			expect(run).toHaveBeenCalledWith(
				SST_BIN(),
				[
					'remove',
					'--stage',
					'dev',
				],
				expect.objectContaining({
					workingDirectory: app,
				}),
			)
		})
	})
})

const RESERVE = path.join('dist', 'domains', 'orders', 'reserve.handler.js')
const NIGHTLY = path.join('dist', 'domains', 'orders', 'nightly.handler.js')

function rewrite(file: string, config: RegisterWith) {
	const source = file === RESERVE ? 'eventbridge-sqs' : 'schedule'
	write(
		path.join(app, file),
		file === RESERVE
			? entrySource(
					'ReserveStock',
					source,
					{
						event: {
							name: 'order.created',
							schema: {},
						},
					},
					{},
					config,
				)
			: entrySource(
					'Nightly',
					source,
					{},
					{
						trigger: {
							schedule: 'cron(0 3 * * ? *)',
						},
					},
					config,
				),
	)
}

describe('deploy in a checkout without .env', () => {
	/** The app's `config.schema.js`, compiled, imported by the handler. */
	function schemaFile(entries: string) {
		clearConfigArchitecture()
		symlinkSync(
			path.resolve(import.meta.dirname, '../../node_modules/zod'),
			path.join(app, 'node_modules', 'zod'),
		)
		write(
			path.join(app, 'dist', 'config', 'config.schema.js'),
			[
				"import { defineConfigSchema, envSchema } from '@turystack/nestjs-config'",
				"import { z } from 'zod'",
				`export const configSchema = defineConfigSchema({ ${entries} })`,
			].join('\n'),
		)
		const file = path.join(app, NIGHTLY)
		writeFileSync(
			file,
			`import '../../config/config.schema.js'\n${readFileSync(file, 'utf8')}`,
		)
	}

	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
		write(
			path.join(root, '.env.example'),
			'DATABASE_URL=\nTEST_DATABASE_URL=\nE2E_DATABASE_URL=\n',
		)
	})

	it('plans from the schema the handlers import, never asking for a test-only name', async () => {
		schemaFile(
			"...envSchema('DATABASE_URL', 'STAGE'), PAYMENT_TOKEN: z.string()",
		)
		expect(existsSync(path.join(root, '.env'))).toBe(false)

		expect(await cli('deploy', '--no-build', '--stage', 'prd')).toBe(0)

		expect(errors).toEqual([])
		expect(port.parameters.mock.calls[0][0]).toEqual([
			'/prd/platform/DATABASE_URL',
			'/prd/platform/PAYMENT_TOKEN',
			'/prd/platform/STAGE',
		])
		const generated = read('sst.generated.ts')
		expect(generated).toContain("const ENV_KEYS = [\n  'STAGE',\n] as const")
		expect(generated).toContain(
			"const SECRET_KEYS = [\n  'DATABASE_URL',\n  'PAYMENT_TOKEN',\n] as const",
		)
		expect(generated).not.toContain('TEST_DATABASE_URL')
		expect(run).toHaveBeenCalledTimes(1)
	})

	it('generates the same file with a developer’s .env that names more', async () => {
		schemaFile("...envSchema('DATABASE_URL')")
		expect(await cli('generate', '--no-build')).toBe(0)
		write(
			path.join(root, '.env'),
			'DATABASE_URL=x\nTEST_DATABASE_URL=x\nPORT=3000\nWORKERS_ROLE_ARN=x\n',
		)

		expect(await cli('generate', '--no-build', '--check')).toBe(0)
	})

	it('names an optional value SSM does not hold and hands it to the stack as unset', async () => {
		schemaFile(
			"...envSchema('DATABASE_URL'), PLAY_BASE_URL: z.url().optional()",
		)
		port.parameters.mockResolvedValueOnce({
			missing: [
				'/prd/platform/PLAY_BASE_URL',
			],
			values: {
				'/prd/platform/DATABASE_URL': 'x',
			},
		})
		process.env[UNSET_KEYS_ENV] = 'DATABASE_URL'

		expect(await cli('deploy', '--no-build', '--stage', 'prd')).toBe(0)

		expect(logs).toContain(
			"⚠ 1 optional value(s) not in SSM for stage prd — the functions run without them, or with the schema's default: PLAY_BASE_URL",
		)
		expect(logs.at(-1)).toMatch(/^✓ 1 SSM value\(s\) present/)
		expect(run.mock.calls[0][2].env[UNSET_KEYS_ENV]).toBe('PLAY_BASE_URL')
	})

	it('stops before SST on a required value SSM does not hold, optional ones aside', async () => {
		schemaFile(
			"...envSchema('DATABASE_URL'), PLAY_BASE_URL: z.url().optional()",
		)
		port.parameters.mockImplementationOnce(async (names) => ({
			missing: names,
			values: {},
		}))

		expect(await cli('deploy', '--no-build', '--stage', 'prd')).toBe(1)
		expect(errors).toEqual([
			'✗ 1 value(s) missing in SSM for stage prd',
			'  - /prd/platform/DATABASE_URL — aws ssm put-parameter --tier Standard --type SecureString --name /prd/platform/DATABASE_URL --value <value>',
		])
		expect(run).not.toHaveBeenCalled()
	})
})

describe('runCli — shared role and VPC', () => {
	const ROLE_ARN = 'arn:aws:iam::123456789012:role/workers'

	/** SSM values by key; anything not listed comes back as 'value'. */
	function ssm(overrides: Record<string, string | undefined>) {
		port.parameters.mockImplementation(async (names) => {
			const values: Record<string, string> = {}
			const missing: string[] = []
			for (const name of names) {
				const key = name.split('/').at(-1)!
				const isAbsent =
					key in overrides ? overrides[key] === undefined : isInfraName(name)
				if (isAbsent) {
					missing.push(name)
				} else {
					values[name] = overrides[key] ?? 'value'
				}
			}
			return {
				missing,
				values,
			}
		})
	}

	/** Both handlers under one workers module with these `infra` options. */
	function registerWith(infra: { role?: boolean; vpc?: boolean }) {
		for (const file of [
			RESERVE,
			NIGHTLY,
		]) {
			rewrite(file, {
				project: 'platform',
				...infra,
			})
		}
	}

	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
	})

	it('generates the role + VPC stack and keeps infra keys out of ENV_KEYS', async () => {
		registerWith({
			role: true,
			vpc: true,
		})

		expect(await cli('generate', '--no-build')).toBe(0)

		const generated = read('sst.generated.ts')
		expect(generated).toContain(
			"const SECRET_KEYS = [\n  'DATABASE_URL',\n] as const",
		)
		expect(generated).toContain('  const role = $dev\n    ? workersRole()')
		expect(generated).toContain('  const vpc = $dev\n    ? undefined')
		expect(generated).toContain(
			"  const workersPolicy = new aws.iam.RolePolicy('WorkersRolePolicy', {",
		)
		expect(generated).not.toContain('const permissions')
		expect(logs).toContain("✓ 1 env key(s) from the workers' config schema")
	})

	it('--check names (role) when only the policy drifted', async () => {
		registerWith({
			role: true,
		})
		expect(await cli('generate', '--no-build')).toBe(0)
		const file = path.join(app, 'sst.generated.ts')
		writeFileSync(
			file,
			readFileSync(file, 'utf8').replace(
				"'logs:PutLogEvents',",
				"'logs:PutLogEvents',\n            'logs:Extra',",
			),
		)
		vi.resetModules()

		expect(await cli('generate', '--no-build', '--check')).toBe(1)
		expect(errors).toEqual([
			'✗ sst.generated.ts ((role)) out of date with the @Handler decorators or the config schema — run `nestjs-events generate`',
		])
	})

	it('checks role and VPC values in SSM together with the env keys', async () => {
		registerWith({
			role: true,
			vpc: true,
		})
		ssm({
			WORKERS_ROLE_ARN: ROLE_ARN,
			WORKERS_VPC_SECURITY_GROUPS: 'sg-0123abcd',
			WORKERS_VPC_SUBNETS: 'subnet-0a1b2c3d, subnet-4e5f6a7b',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)

		expect(port.parameters).toHaveBeenCalledTimes(1)
		expect(port.parameters).toHaveBeenCalledWith([
			'/dev/platform/DATABASE_URL',
			'/dev/platform/WORKERS_ROLE_ARN',
			'/dev/platform/WORKERS_VPC_SECURITY_GROUPS',
			'/dev/platform/WORKERS_VPC_SUBNETS',
		])
		expect(run).toHaveBeenCalledTimes(1)
	})

	it('refuses a stage whose role and network the workers module does not use', async () => {
		ssm({
			WORKERS_ROLE_ARN: ROLE_ARN,
			WORKERS_VPC_SUBNETS: 'subnet-0a1b2c3d',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ The stage has a role or a network the workers module does not use',
			'  - /dev/platform/WORKERS_ROLE_ARN — set infra.role: true in WorkersModule.register and run `nestjs-events generate`',
			'  - /dev/platform/WORKERS_VPC_SUBNETS — set infra.vpc: true in WorkersModule.register and run `nestjs-events generate`',
		])
		expect(run).not.toHaveBeenCalled()
	})

	it('asks only for the role when there is no VPC', async () => {
		registerWith({
			role: true,
		})
		ssm({
			WORKERS_ROLE_ARN: ROLE_ARN,
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
		expect(port.parameters).toHaveBeenCalledWith([
			'/dev/platform/DATABASE_URL',
			'/dev/platform/WORKERS_ROLE_ARN',
		])
	})

	it('prints the right put-parameter type for each missing key', async () => {
		registerWith({
			role: true,
			vpc: true,
		})
		ssm({
			DATABASE_URL: undefined,
			WORKERS_ROLE_ARN: undefined,
			WORKERS_VPC_SECURITY_GROUPS: undefined,
			WORKERS_VPC_SUBNETS: undefined,
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ 4 value(s) missing in SSM for stage dev',
			'  - /dev/platform/DATABASE_URL — aws ssm put-parameter --tier Standard --type SecureString --name /dev/platform/DATABASE_URL --value <value>',
			'  - /dev/platform/WORKERS_ROLE_ARN — aws ssm put-parameter --tier Standard --type String --name /dev/platform/WORKERS_ROLE_ARN --value <value>',
			'  - /dev/platform/WORKERS_VPC_SECURITY_GROUPS — aws ssm put-parameter --tier Standard --type StringList --name /dev/platform/WORKERS_VPC_SECURITY_GROUPS --value <value>',
			'  - /dev/platform/WORKERS_VPC_SUBNETS — aws ssm put-parameter --tier Standard --type StringList --name /dev/platform/WORKERS_VPC_SUBNETS --value <value>',
		])
		expect(run).not.toHaveBeenCalled()
	})

	it.each([
		'arn:aws:iam::123456789012:role/service-role/workers',
		'arn:aws:iam::12345:role/workers',
		'arn:aws:iam::123456789012:user/workers',
		'workers',
		'',
	])('rejects role value %j', async (value) => {
		registerWith({
			role: true,
		})
		ssm({
			WORKERS_ROLE_ARN: value,
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ Invalid role/VPC values in SSM for stage dev',
			`  - /dev/platform/WORKERS_ROLE_ARN: "${value}" is not an IAM role ARN without a path (arn:aws:iam::<account>:role/<name>) — SST reads the name after the first "/"`,
		])
		expect(run).not.toHaveBeenCalled()
	})

	it.each([
		'arn:aws:iam::123456789012:role/workers',
		'arn:aws-cn:iam::123456789012:role/workers',
		'arn:aws-us-gov:iam::123456789012:role/my.role+x=y,z@w-1',
	])('accepts role value %s', async (value) => {
		registerWith({
			role: true,
		})
		ssm({
			WORKERS_ROLE_ARN: value,
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
	})

	it('reports every malformed VPC list at once', async () => {
		registerWith({
			vpc: true,
		})
		ssm({
			WORKERS_VPC_SECURITY_GROUPS: 'sg-0123,',
			WORKERS_VPC_SUBNETS: 'subnet-0a1b,sg-0123',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ Invalid role/VPC values in SSM for stage dev',
			'  - /dev/platform/WORKERS_VPC_SECURITY_GROUPS: expected a comma-separated StringList of sg-… ids, got "sg-0123,"',
			'  - /dev/platform/WORKERS_VPC_SUBNETS: expected a comma-separated StringList of subnet-… ids, got "subnet-0a1b,sg-0123"',
		])
	})

	it.each([
		'',
		'subnet-XYZ',
		'subnet-0a1b subnet-2c3d',
	])('rejects subnets %j', async (value) => {
		registerWith({
			vpc: true,
		})
		ssm({
			WORKERS_VPC_SECURITY_GROUPS: 'sg-1',
			WORKERS_VPC_SUBNETS: value,
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors[0]).toBe('✗ Invalid role/VPC values in SSM for stage dev')
		expect(errors).toHaveLength(2)
	})

	it('does not count role and VPC values against the 4 KB environment', async () => {
		registerWith({
			role: true,
			vpc: true,
		})
		const subnets = Array.from(
			{
				length: 240,
			},
			(_, index) => `subnet-${index.toString(16).padStart(8, '0')}`,
		).join(',')
		ssm({
			WORKERS_ROLE_ARN: ROLE_ARN,
			WORKERS_VPC_SECURITY_GROUPS: 'sg-1',
			WORKERS_VPC_SUBNETS: subnets,
		})

		// over the limit with what the functions carry, if it were counted
		expect(subnets.length + 256).toBeGreaterThan(4090)
		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
		// 1 env key + 3 role/VPC values checked; only the env key is sized
		expect(logs.at(-1)).toMatch(
			/^✓ 4 SSM value\(s\) present · environment ~\d+\/4096 bytes$/,
		)
	})
})

describe('runCli — project config, bucket and names', () => {
	function s3Entry(config: RegisterWith, name = 'Avatar') {
		write(
			path.join(
				app,
				'dist',
				'domains',
				'orders',
				`${name.toLowerCase()}.handler.js`,
			),
			entrySource(
				name,
				's3',
				{},
				{
					trigger: {
						path: 'avatars/',
						suffix: '.png',
					},
				},
				config,
			),
		)
	}

	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
	})

	describe('resolveConfig', () => {
		it('requires a WorkersModule.register call', async () => {
			rewrite(NIGHTLY, 'none')
			rewrite(RESERVE, 'none')

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors).toEqual([
				'✗ No WorkersModule.register({ project }) — every handler imports the workers module, and the project name prefixes every resource',
			])
		})

		it('accepts a handler that does not register while another does', async () => {
			rewrite(NIGHTLY, 'none')

			expect(await cli('generate', '--no-build')).toBe(0)
		})

		it('rejects differing configs, listing each', async () => {
			rewrite(NIGHTLY, {
				bucket: 'files',
				project: 'platform',
			})

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors).toEqual([
				'✗ WorkersModule.register differs between handlers — share one workers module',
				'  - {"bucket":"files","project":"platform"}',
				'  - {"project":"platform"}',
			])
		})

		it('reports invalid names from register', async () => {
			rewrite(NIGHTLY, {
				project: 'Platform',
			})
			rewrite(RESERVE, {
				project: 'Platform',
			})

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors).toEqual([
				'✗ Invalid @Handler infrastructure',
				'  - WorkersModule.register project: Project "Platform" must be at most 16 lowercase letters, digits and single -, starting with a letter',
			])
		})
	})

	describe('sst.config.ts naming', () => {
		it('writes a config naming <project>-workers', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			expect(read('sst.config.ts')).toContain("      name: 'platform-workers',")
		})

		it.each([
			[
				'generate',
			],
			[
				'generate',
				'--check',
			],
		])(
			'fails %s when an existing config names another app',
			async (...argv) => {
				write(
					path.join(app, 'sst.config.ts'),
					"export default $config({ app: () => ({ name: 'platform' }) })\n",
				)

				expect(await cli(...argv, '--no-build')).toBe(1)
				expect(errors).toEqual([
					"✗ sst.config.ts does not name the app platform-workers — set `name: 'platform-workers'` (on a deployed app, a new name means a new stack)",
				])
				expect(read('sst.config.ts')).toBe(
					"export default $config({ app: () => ({ name: 'platform' }) })\n",
				)
			},
		)
	})

	describe('provided keys', () => {
		it('logs one provided key in the singular', async () => {
			expect(await cli('generate', '--no-build')).toBe(0)
			expect(logs).toContain(
				"  EVENT_BUS_NAME comes from the stack's own resources, not SSM",
			)
		})

		it('logs several provided keys in the plural, and keeps BUCKET_NAME out of SSM', async () => {
			declareSchema('BUCKET_NAME', 'DATABASE_URL', 'EVENT_BUS_NAME')
			rewrite(NIGHTLY, {
				bucket: 'files',
				project: 'platform',
			})
			rewrite(RESERVE, {
				bucket: 'files',
				project: 'platform',
			})

			expect(await cli('generate', '--no-build')).toBe(0)
			expect(logs).toContain(
				"  BUCKET_NAME, EVENT_BUS_NAME come from the stack's own resources, not SSM",
			)
			expect(read('sst.generated.ts')).toContain(
				"const SECRET_KEYS = [\n  'DATABASE_URL',\n] as const",
			)
		})

		it('sends BUCKET_NAME through SSM when the app has no bucket', async () => {
			declareSchema('BUCKET_NAME', 'DATABASE_URL')

			expect(await cli('generate', '--no-build')).toBe(0)
			expect(read('sst.generated.ts')).toContain("  'BUCKET_NAME',")
		})
	})

	describe('S3 handlers', () => {
		const BUCKET = {
			bucket: 'files',
			project: 'platform',
		}

		it('generates the bucket and the S3 wiring', async () => {
			rewrite(NIGHTLY, BUCKET)
			rewrite(RESERVE, BUCKET)
			s3Entry(BUCKET)

			expect(await cli('generate', '--no-build')).toBe(0)
			const generated = read('sst.generated.ts')
			expect(generated).toContain(
				"  const bucket = new sst.aws.Bucket('Bucket', {",
			)
			expect(generated).toContain(
				"  const defaultBus = sst.aws.Bus.get('DefaultBus', 'default')",
			)
			expect(generated).toContain(
				"  defaultBus.subscribeQueue('Avatar', avatarQueue, {",
			)
			expect(generated).toContain("              wildcard: 'avatars/*.png',")
			expect(logs).toContain(
				'✓ 3 handler(s): Avatar [s3], Nightly [schedule], ReserveStock [eventbridge-sqs]',
			)
		})

		it('fails an S3 handler without a project bucket', async () => {
			s3Entry(PLATFORM)

			expect(await cli('generate', '--no-build')).toBe(1)
			expect(errors).toEqual([
				'✗ Invalid @Handler infrastructure',
				'  - Avatar (dist/domains/orders/avatar.handler.js): s3 handlers listen to the project bucket — set WorkersModule.register infra.bucket',
			])
		})

		it('sizes the environment with the exact bus and bucket names', async () => {
			rewrite(NIGHTLY, BUCKET)
			rewrite(RESERVE, BUCKET)
			declareSchema('EMAIL_FROM')
			const fixed = JSON.stringify({
				BUCKET_NAME: 'dev-platform-files-xxxxxx-bucket',
				EMAIL_FROM: '',
				EVENT_BUS_NAME: 'dev-platform-bus',
				FUNCTION_TIMEOUT_SECONDS: '900',
				IDEMPOTENCY_TABLE_NAME: 'dev-platform-idempotency-table',
			}).length
			const room = 4096 - 256 - fixed
			port.parameters.mockImplementationOnce(async (names) => ({
				missing: [],
				values: {
					[names[0]]: 'x'.repeat(room),
				},
			}))

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(logs.at(-1)).toBe(
				'✓ 1 SSM value(s) present · environment ~4096/4096 bytes',
			)

			port.parameters.mockImplementationOnce(async (names) => ({
				missing: [],
				values: {
					[names[0]]: 'x'.repeat(room + 1),
				},
			}))
			errors = []
			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
			expect(errors[0]).toBe(
				"✗ Environment is ~4097 bytes, over Lambda's 4096 (256 kept for SST's own keys)",
			)
		})
	})

	describe('names past AWS’s limits', () => {
		it('deploys a handler whose names exceed 64: the stack abbreviates them', async () => {
			const id = `N${'x'.repeat(62)}`
			write(
				path.join(app, 'dist', 'domains', 'orders', 'long.handler.js'),
				entrySource(
					id,
					'schedule',
					{},
					{
						trigger: {
							schedule: 'rate(1 hour)',
						},
					},
				),
			)

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(read('sst.generated.ts')).toContain(
				`    name: name('ord', 'n${'x'.repeat(62)}', 'sch'),`,
			)
			expect(run).toHaveBeenCalledTimes(1)
		})

		it('deploys a bucket whose name exceeds 63, abbreviated the same way', async () => {
			const long = {
				bucket: `b${'x'.repeat(60)}`,
				project: 'platform',
			}
			rewrite(NIGHTLY, long)
			rewrite(RESERVE, long)

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
		})
	})
})

describe('runCli — reserved S3 bucket names', () => {
	function withConfig(config: RegisterWith) {
		rmSync(path.join(app, 'dist'), {
			force: true,
			recursive: true,
		})
		write(
			path.join(app, 'dist', 'domains', 'orders', 'only.handler.js'),
			entrySource(
				'Only',
				'schedule',
				{},
				{
					trigger: {
						schedule: 'rate(1 hour)',
					},
				},
				config,
			),
		)
	}

	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
	})

	it('refuses a stage xn--a before any name: a stage holds no -', async () => {
		withConfig({
			bucket: 'files',
			project: 'platform',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'xn--a')).toBe(1)
		expect(errors[0]).toMatch(/^✗ Stage "xn--a" must be at most 12/)
	})

	it.each([
		[
			'sthree',
			'platform',
			'files',
		],
		[
			'amzn',
			's3-demo',
			'files',
		],
	])(
		'rejects stage %s, project %s, bucket %s',
		async (stage, project, bucket) => {
			withConfig({
				bucket,
				project,
			})

			expect(await cli('deploy', '--no-build', '--stage', stage)).toBe(1)
			expect(errors).toEqual([
				`✗ Resource names AWS would reject for stage ${stage}`,
				`  - ${stage}-${project}-${bucket}-xxxxxx-bucket starts with a prefix S3 reserves — rename the stage or project`,
			])
			expect(port.parameters).not.toHaveBeenCalled()
		},
	)

	// a fresh temp app per case: a rewritten entry would come back from the
	// module cache with its first config
	it.each([
		's3alias',
		'files--ol-s3',
		'files--x-s3',
		'files--table-s3',
	])(
		'accepts bucket %s — S3 reserved suffixes cannot occur, the hash follows',
		async (bucket) => {
			withConfig({
				bucket,
				project: 'platform',
			})

			expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
			expect(read('sst.generated.ts')).toContain(
				`bucketName(stage, PROJECT, '${bucket}', value)`,
			)
		},
	)

	it('accepts look-alikes that S3 does not reserve', async () => {
		withConfig({
			bucket: 's3alias-files',
			project: 'xn-platform',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
		expect(await cli('deploy', '--no-build', '--stage', 'sthreex')).toBe(0)
	})

	it('ignores the rule when the stack creates no bucket', async () => {
		withConfig({
			project: 'platform',
		})

		expect(await cli('deploy', '--no-build', '--stage', 'sthree')).toBe(0)
	})
})

describe('runCli — dynamodb-stream', () => {
	const ORDER = {
		attributes: {
			order_id: {
				__optional: false,
				__type: 'string',
			},
		},
		key: {
			partition: 'order_id',
		},
		name: 'order',
	}
	const STREAM_ARN =
		'arn:aws:dynamodb:us-east-1:123456789012:table/dev-order/stream/2026-10-31T00:00:00.000'

	function streamEntry(name: string, infra: unknown = {}) {
		write(
			path.join(
				app,
				'dist',
				'domains',
				'orders',
				`${name.toLowerCase()}.handler.js`,
			),
			entrySource(
				name,
				'dynamodb-stream',
				{
					table: ORDER,
				},
				infra,
			),
		)
	}

	/** SSM answers every name with `value`, the stream key with `stream`. */
	function ssmStream(stream: string | undefined) {
		port.parameters.mockImplementation(async (names) => ({
			missing: names.filter((name) => {
				if (isInfraName(name)) {
					return true
				}

				if (stream !== undefined) {
					return false
				}

				return name.endsWith('/STREAM_ORDER')
			}),
			values: Object.fromEntries(
				names
					.filter((name) => {
						if (isInfraName(name)) {
							return false
						}

						if (stream !== undefined) {
							return true
						}

						const isStreamKey = name.endsWith('/STREAM_ORDER')

						return !isStreamKey
					})
					.map((name) => {
						const isStreamKey = name.endsWith('/STREAM_ORDER')

						return [
							name,
							isStreamKey ? (stream as string) : 'value',
						]
					}),
			),
		}))
	}

	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
	})

	it('generates the stream ARN input and the stream consumer', async () => {
		streamEntry('IndexOrder', {
			changes: [
				'created',
			],
		})

		expect(await cli('generate', '--no-build')).toBe(0)

		const generated = read('sst.generated.ts')
		expect(generated).toContain(
			// biome-ignore lint/suspicious/noTemplateCurlyInString: generated source
			'    STREAM_ORDER: aws.ssm.getParameterOutput({\n      name: `${ssm}/STREAM_ORDER`,\n    }).value,',
		)
		expect(generated).toContain('  // IndexOrder — dynamodb-stream')
		expect(generated).toContain(
			"  new aws.lambda.EventSourceMapping('IndexOrderStream', {",
		)
		expect(generated).toContain(
			'          pattern: \'{"eventName":["INSERT"]}\',',
		)
		expect(logs).toContain(
			'✓ 3 handler(s): IndexOrder [dynamodb-stream], Nightly [schedule], ReserveStock [eventbridge-sqs]',
		)
	})

	it('generate --check fails a third consumer of one stream and suggests a relay', async () => {
		streamEntry('IndexOrder')
		streamEntry('CountOrder')
		streamEntry('AuditOrder')

		expect(await cli('generate', '--no-build', '--check')).toBe(1)
		expect(errors).toEqual([
			'✗ Invalid @Handler infrastructure',
			'  - STREAM_ORDER: 3 dynamodb-stream handlers (AuditOrder, CountOrder, IndexOrder) — AWS recommends at most 2 consumers per stream. Keep one relay handler that republishes each change to EventBridge — PublisherService.publish inside IdempotencyService.run(change.sequence, …) — and move the others to eventbridge handlers of that event',
		])
	})

	it('deploy reads STREAM_<TABLE> from SSM with the env keys', async () => {
		streamEntry('IndexOrder')
		ssmStream(STREAM_ARN)

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(0)
		expect(port.parameters).toHaveBeenCalledWith([
			'/dev/platform/DATABASE_URL',
			'/dev/platform/STREAM_ORDER',
		])
		expect(run).toHaveBeenCalledTimes(1)
	})

	it('lists a missing STREAM_<TABLE> with a String put-parameter', async () => {
		streamEntry('IndexOrder')
		ssmStream(undefined)

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ 1 value(s) missing in SSM for stage dev',
			'  - /dev/platform/STREAM_ORDER — aws ssm put-parameter --tier Standard --type String --name /dev/platform/STREAM_ORDER --value <value>',
		])
		expect(run).not.toHaveBeenCalled()
	})

	it.each([
		'arn:aws:dynamodb:us-east-1:123456789012:table/dev-order',
		'arn:aws:kinesis:us-east-1:123456789012:stream/orders',
		'value',
	])('rejects stream value %j', async (value) => {
		streamEntry('IndexOrder')
		ssmStream(value)

		expect(await cli('deploy', '--no-build', '--stage', 'dev')).toBe(1)
		expect(errors).toEqual([
			'✗ Invalid stream ARNs in SSM for stage dev',
			`  - /dev/platform/STREAM_ORDER: "${value}" is not a DynamoDB stream ARN (arn:aws:dynamodb:<region>:<account>:table/<name>/stream/<label>) — the table needs StreamViewType NEW_AND_OLD_IMAGES`,
		])
		expect(run).not.toHaveBeenCalled()
	})
})

describe('runCli — dev (sst dev, Live)', () => {
	beforeEach(() => {
		write(SST_BIN(), '#!/bin/sh\n')
	})

	it.each([
		'dev',
		'stg',
		'prd',
	])(
		'refuses the deploy stage %s: sst dev replaces its functions with stubs',
		async (stage) => {
			expect(await cli('dev', '--no-build', '--stage', stage)).toBe(1)
			expect(errors[0]).toMatch(
				new RegExp(`^✗ dev runs on your own stage, not ${stage} — sst dev`),
			)
			expect(aws).not.toHaveBeenCalled()
			expect(started).toEqual([])
			expect(run).not.toHaveBeenCalled()
		},
	)

	it('refuses a stage of its own the project deploys: the infra wrote its workers role', async () => {
		port.parameters.mockResolvedValueOnce({
			missing: [],
			values: {
				'/qa/platform/WORKERS_ROLE_ARN': 'arn:aws:iam::123456789012:role/x',
			},
		})
		expect(await cli('dev', '--no-build', '--stage', 'qa')).toBe(1)
		expect(port.parameters).toHaveBeenCalledWith([
			'/qa/platform/WORKERS_ROLE_ARN',
		])
		expect(run).not.toHaveBeenCalled()
	})

	it('refuses a stage that is no stage name, and a missing one', async () => {
		expect(await cli('dev', '--no-build', '--stage', 'joao-x')).toBe(1)
		expect(errors[0]).toMatch(/^✗ Stage "joao-x" must be at most 12/)
		errors = []
		expect(await cli('dev', '--no-build')).toBe(1)
		expect(errors[0]).toBe(
			'✗ --stage is required — the same infra deploys to whichever stage you name',
		)
		expect(run).not.toHaveBeenCalled()
	})

	it('generates, starts tsc --watch, then runs sst dev on the stage in one stream', async () => {
		expect(await cli('dev', '--no-build', '--stage', 'joao')).toBe(0)

		expect(read('sst.generated.ts')).toContain(
			"from '@turystack/nestjs-events/names'",
		)
		expect(logs).toContain(
			'→ sst dev · stage joao · account 123456789012 · us-east-1 · arn:aws:iam::123456789012:user/dev',
		)
		expect(started).toEqual([
			{
				command: 'pnpm',
				commandArguments: [
					'exec',
					'tsc',
					'--watch',
					'--preserveWatchOutput',
					'-p',
					'tsconfig.json',
				],
				stopped: true,
				workingDirectory: app,
			},
		])
		expect(run).toHaveBeenCalledTimes(1)
		expect(run).toHaveBeenCalledWith(
			SST_BIN(),
			[
				'dev',
				'--stage',
				'joao',
				'--mode=mono',
			],
			expect.objectContaining({
				workingDirectory: app,
			}),
		)
		// a developer's stage keeps nothing in SSM: only the infra's mark is looked up
		expect(port.parameters.mock.calls).toEqual([
			[
				[
					'/joao/platform/WORKERS_ROLE_ARN',
				],
			],
		])
	})

	it('watches with the app’s build:watch script, or tsconfig.build.json, when there is one', async () => {
		write(path.join(app, 'tsconfig.build.json'), '{}')
		expect(await cli('dev', '--no-build', '--stage', 'joao')).toBe(0)
		expect(started[0].commandArguments).toEqual([
			'exec',
			'tsc',
			'--watch',
			'--preserveWatchOutput',
			'-p',
			'tsconfig.build.json',
		])

		write(
			path.join(app, 'package.json'),
			JSON.stringify({
				scripts: {
					'build:watch': 'tsc -p tsconfig.build.json --watch',
				},
			}),
		)
		vi.resetModules()
		expect(await cli('dev', '--no-build', '--stage', 'joao')).toBe(0)
		expect(started[1].commandArguments).toEqual([
			'run',
			'build:watch',
		])
	})

	it('hands sst dev the profile and region, and its exit code back', async () => {
		run.mockResolvedValueOnce(3)

		expect(
			await cli(
				'dev',
				'--no-build',
				'--stage',
				'joao',
				'--profile',
				'sandbox',
				'--region',
				'sa-east-1',
			),
		).toBe(3)
		expect(run.mock.calls[0][2].env).toMatchObject({
			AWS_PROFILE: 'sandbox',
			AWS_REGION: 'sa-east-1',
		})
		expect(started[0].stopped).toBe(true)
	})

	it('stops the watcher when sst dev throws', async () => {
		run.mockRejectedValueOnce(new Error('spawn sst ENOENT'))

		await expect(cli('dev', '--no-build', '--stage', 'joao')).rejects.toThrow(
			'spawn sst ENOENT',
		)
		expect(started[0].stopped).toBe(true)
	})

	it('needs the workers app’s own sst, before starting anything', async () => {
		rmSync(SST_BIN())

		expect(await cli('dev', '--no-build', '--stage', 'joao')).toBe(1)
		expect(errors[0]).toBe(
			'✗ sst is not installed in the workers app — add it as a devDependency',
		)
		expect(started).toEqual([])
	})

	it('needs the stream ARNs, the one value a developer’s stage reads from SSM', async () => {
		write(
			path.join(app, 'dist', 'domains', 'orders', 'index-order.handler.js'),
			entrySource(
				'IndexOrder',
				'dynamodb-stream',
				{
					table: {
						attributes: {
							order_id: {
								__optional: false,
								__type: 'string',
							},
						},
						key: {
							partition: 'order_id',
						},
						name: 'order',
					},
				},
				{},
			),
		)
		port.parameters.mockImplementation(async (names) => ({
			missing: names,
			values: {},
		}))

		expect(await cli('dev', '--no-build', '--stage', 'joao')).toBe(1)
		expect(port.parameters).toHaveBeenCalledWith([
			'/joao/platform/STREAM_ORDER',
		])
		expect(errors).toEqual([
			'✗ 1 stream ARN(s) missing in SSM for stage joao',
			'  - /joao/platform/STREAM_ORDER — aws ssm put-parameter --tier Standard --type String --name /joao/platform/STREAM_ORDER --value <stream ARN>',
		])
		expect(started).toEqual([])
	})

	it('lists dev in the usage', async () => {
		expect(await cli('help')).toBe(0)
		expect(logs.join('\n')).toContain('  dev                 generate +')
	})
})

describe('watchCommandOf', () => {
	it('falls back to tsc --watch on tsconfig.json without an app package.json', () => {
		expect(watchCommandOf(path.join(os.tmpdir(), 'no-such-app'))).toEqual({
			command: 'pnpm',
			commandArguments: [
				'exec',
				'tsc',
				'--watch',
				'--preserveWatchOutput',
				'-p',
				'tsconfig.json',
			],
		})
	})
})

describe('runCli — the processes it really runs', () => {
	/** An executable on this machine, standing for the real one. */
	function script(file: string, ...lines: string[]) {
		write(
			file,
			[
				'#!/bin/sh',
				...lines,
			].join('\n'),
		)
		chmodSync(file, 0o755)
	}

	/** A `pnpm` of the test's own, first on the PATH. */
	function fakePnpm(...lines: string[]) {
		const bin = path.join(root, 'bin')

		script(path.join(bin, 'pnpm'), ...lines)
		process.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`
	}

	afterEach(() => {
		vi.restoreAllMocks()
	})

	it('builds the app with its own script and reports on the console', async () => {
		const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

		write(
			path.join(app, 'package.json'),
			JSON.stringify({
				scripts: {
					build: 'build',
				},
			}),
		)
		renameSync(path.join(app, 'dist'), path.join(app, 'built'))
		fakePnpm('echo "$@" > pnpm.arguments', 'cp -R built dist')

		expect(
			await runCli(
				[
					'generate',
				],
				app,
			),
		).toBe(0)

		expect(read('pnpm.arguments')).toBe('run build\n')
		expect(existsSync(path.join(app, 'sst.generated.ts'))).toBe(true)
		expect(log).toHaveBeenCalledWith('✓ wrote sst.generated.ts')
	})

	it('fails with the build’s own exit code, on the console', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

		write(
			path.join(app, 'package.json'),
			JSON.stringify({
				scripts: {
					build: 'build',
				},
			}),
		)
		fakePnpm('exit 3')

		expect(
			await runCli(
				[
					'generate',
				],
				app,
			),
		).toBe(1)
		expect(error).toHaveBeenCalledWith(
			expect.stringContaining('`pnpm run build` failed with exit code 3'),
		)
	})

	it.each([
		[
			'adopts the retained table when sst exports a state without it',
			`echo '{"resources":[]}'`,
			'dev-platform-idempotency-table',
		],
		[
			'imports nothing when sst exports the table',
			`echo '{"resources":[{"type":"aws:dynamodb/table:Table","id":"dev-platform-idempotency-table"}]}'`,
			undefined,
		],
	])('%s', async (_case, output, imported) => {
		script(SST_BIN(), 'echo "$@" > sst.arguments', output)
		port.tableExists.mockResolvedValueOnce(true)

		expect(
			await runCli(
				[
					'deploy',
					'--no-build',
					'--stage',
					'dev',
				],
				app,
				{
					...fakeDependencies(),
					capture: undefined,
				},
			),
		).toBe(0)
		expect(read('sst.arguments')).toBe('state export --stage dev\n')
		expect(
			run.mock.calls[0][2].env.NESTJS_EVENTS_IMPORT_IDEMPOTENCY_TABLE,
		).toBe(imported)
	})
})
