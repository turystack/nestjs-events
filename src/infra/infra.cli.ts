import { spawn } from 'node:child_process'
import {
	existsSync,
	readFileSync,
	rmSync,
	watch as watchDirectory,
	writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { type AwsPort, createAwsPort } from '@/infra/infra.aws.js'
import { declaredVariables } from '@/infra/infra.config.js'
import {
	type DiscoveredHandler,
	discoverHandlers,
} from '@/infra/infra.discover.js'
import {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	ENV_SIZE_LIMIT,
	envSize,
	findWorkspaceRoot,
	INFRA_ENV_KEYS,
	namePrefix,
	oversizedParameters,
	PARAMETER_SIZE_LIMIT,
	partitionEnvKeys,
	readEnvKeys,
	SST_ENV_RESERVE,
	secretsEnvironment,
	ssmPrefix,
	UNSET_KEYS_ENV,
} from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'
import { createLocalAwsPort, loadLocalSdk } from '@/infra/infra.local.aws.js'
import {
	bundleEntries,
	type Esbuild,
	type ImportedOptionalPeer,
	loadEsbuild,
	missingOptionalPeers,
	zipOneFile,
} from '@/infra/infra.local.bundle.js'
import {
	entryFileOf,
	formatRows,
	type LocalAwsPort,
	type LocalTarget,
	localEnvironment,
	localHandlerString,
	localPlan,
	localTarget,
	maskedEnvironmentLines,
	provisionLocal,
	pruneLocal,
} from '@/infra/infra.local.js'
import { acquireLocalLock } from '@/infra/infra.local.lock.js'
import {
	bucketName,
	busName,
	idempotencyTableName,
	readDomainCodes,
	stageNameProblem,
} from '@/infra/infra.names.js'
import { outboxRelayProblem } from '@/infra/infra.outbox.js'
import { type InfraPlan, planInfra } from '@/infra/infra.plan.js'
import {
	driftedBlocks,
	GENERATED_FILE,
	IDEMPOTENCY_TABLE_IMPORT_ENV,
	renderConfig,
	renderGenerated,
	streamKeysOf,
} from '@/infra/infra.render.js'
import { loadSecretRule } from '@/infra/infra.secrets.js'
import {
	bundleProblems,
	DEFAULT_BUNDLE_LIMIT_MEGABYTES,
	describeBundle,
	weighBundles,
} from '@/infra/infra.size.js'
import {
	OUTBOX_DATABASE_ENV,
	OUTBOX_RELAY_HANDLER,
} from '@/outbox/outbox.relay.js'
import {
	EMULATOR_STAGES,
	type EmulatorHostLookup,
	resolveEmulatorHost,
} from '@/publisher/publisher.emulator.js'
import { infraRegistry } from '@/workers/workers.decorator.js'
import {
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_ENV,
} from '@/workers/workers.deduplication.constants.js'
import type { InfraConfig } from '@/workers/workers.types.js'

/** Side effects the CLI performs, injectable so tests never touch AWS or spawn. */
export type CliDependencies = {
	aws: (region?: string) => Promise<AwsPort>
	error: (line: string) => void
	log: (line: string) => void
	/** Runs a command with inherited stdio and resolves its exit code. */
	run: (
		command: string,
		commandArguments: string[],
		options: {
			workingDirectory: string
			env: NodeJS.ProcessEnv
		},
	) => Promise<number>
	/**
	 * Runs a command and resolves its exit code and stdout, printing neither
	 * (`sst state export`). Defaults to a real spawn.
	 */
	capture?: (
		command: string,
		commandArguments: string[],
		options: {
			workingDirectory: string
			env: NodeJS.ProcessEnv
		},
	) => Promise<{
		code: number
		stdout: string
	}>
	/**
	 * Starts a command that runs beside another (the `tsc --watch` of `dev`),
	 * inherited stdio; `stop` ends it.
	 */
	start: (
		command: string,
		commandArguments: string[],
		options: {
			workingDirectory: string
			env: NodeJS.ProcessEnv
		},
	) => {
		stop: () => void
	}
	/** What `local` talks to; each part defaults to the real one. */
	local?: Partial<LocalDependencies>
}

/** The side effects of `nestjs-events local`, injectable so tests never reach an emulator. */
export type LocalDependencies = {
	/** esbuild, from the workers app. */
	esbuild: (appDir: string) => Promise<Esbuild>
	/** The emulator, through the SDK clients of the workers app. */
	port: (target: LocalTarget, appDir: string) => Promise<LocalAwsPort>
	/** Calls `onChange` when a file under `directory` changes; `close` stops it. */
	watch: (
		directory: string,
		onChange: () => void,
	) => {
		close: () => void
	}
	/** Resolves when `--watch` should end (Ctrl-C). */
	untilStopped: () => Promise<void>
	/** Resolves a docker service name, to prove it is no public host. */
	lookup?: EmulatorHostLookup
	/** Where the one-run-per-emulator lock lives; the system temp directory by default. */
	lockDirectory?: string
}

const defaultLocalDependencies: LocalDependencies = {
	esbuild: loadEsbuild,
	port: async (target, appDir) =>
		createLocalAwsPort(target, await loadLocalSdk(appDir)),
	untilStopped: () =>
		new Promise((resolve) => {
			process.once('SIGINT', () => resolve())
			process.once('SIGTERM', () => resolve())
		}),
	watch: (directory, onChange) => {
		const watcher = watchDirectory(
			directory,
			{
				recursive: true,
			},
			onChange,
		)
		return {
			close: () => watcher.close(),
		}
	},
}

const defaultDependencies: CliDependencies = {
	aws: createAwsPort,
	capture: (command, commandArguments, options) =>
		new Promise((resolve, reject) => {
			const child = spawn(command, commandArguments, {
				cwd: options.workingDirectory,
				env: options.env,
				shell: process.platform === 'win32',
				stdio: [
					'ignore',
					'pipe',
					'ignore',
				],
			})
			const chunks: Buffer[] = []
			child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
			child.on('error', reject)
			child.on('close', (code) =>
				resolve({
					code: code ?? 1,
					stdout: Buffer.concat(chunks).toString('utf8'),
				}),
			)
		}),
	error: (line) => console.error(line),
	log: (line) => console.log(line),
	run: (command, commandArguments, options) =>
		new Promise((resolve, reject) => {
			const child = spawn(command, commandArguments, {
				cwd: options.workingDirectory,
				env: options.env,
				// `pnpm` and `.bin/sst` are .cmd shims on Windows, runnable only via a shell
				shell: process.platform === 'win32',
				stdio: 'inherit',
			})
			child.on('error', reject)
			child.on('exit', (code) => resolve(code ?? 1))
		}),
	start: (command, commandArguments, options) => {
		const child = spawn(command, commandArguments, {
			cwd: options.workingDirectory,
			env: options.env,
			shell: process.platform === 'win32',
			stdio: 'inherit',
		})
		child.on('error', (error) => console.error(error.message))
		return {
			stop: () => {
				child.kill()
			},
		}
	},
}

const USAGE = `Usage: nestjs-events <command> [options]

Run inside the workers app (the directory holding sst.config.ts).

Commands:
  generate            Build, discover the @Handler entries, write ${GENERATED_FILE}
  size                Weigh every function's bundle as the deploy builds it; fails
                      over --max-mb, or when a function that only sends
                      notifications bundles what renders them
  diff                generate + AWS checks + sst diff
  deploy              generate + AWS checks + sst deploy
  remove              sst remove (needs --yes)
  dev                 generate + \`tsc --watch\` + sst dev (Live) on your own stage:
                      the functions run on this machine and read the root .env
  local               The deployed stack on a local AWS emulator (Floci,
                      LocalStack) at AWS_ENDPOINT_URL: bundles every handler,
                      creates or updates bus, role, queues + DLQs, rules,
                      schedules, functions, mappings and log groups, prints
                      them. Refuses unless the endpoint is 127.0.0.1, localhost
                      or a docker service name and the keys are test/test

Stages: at most 12 lowercase letters and digits (dev, stg, prd, or yours: joao).
dev refuses dev, stg, prd and any stage the project deploys — sst dev replaces a stage's functions with stubs.
local and e2e are the emulator's stages (the developer's stack and the local
E2E target's, each with its own names): deploy, diff and dev refuse them. One
local run per emulator at a time (a lock in the temp directory).

Options:
  --stage <name>      Stage to diff, deploy or remove (required for those)
  --profile <name>    AWS profile; defaults to AWS_PROFILE / the default chain
  --region <name>     AWS region; defaults to AWS_REGION / the profile's region
  --check             generate: fail if ${GENERATED_FILE} is stale, write nothing
  --no-build          Skip \`pnpm run build\`; dist/ must already be current
  --out-dir <dir>     Compiled output to scan (default: dist)
  --yes               Confirm remove
  --max-mb <number>   size: the heaviest bundle accepted (default: ${DEFAULT_BUNDLE_LIMIT_MEGABYTES})
  --allow-rendering <dom-handler>
                      size: a function that does render, repeatable
  --env-file <path>   local: an env file the functions read, repeatable — a
                      later file wins (default: the root .env)
  --watch             local: rebuild on a change under src/ and update the
                      functions whose bundle changed
`

/** Length of the bucket's account hash suffix. */
const HASH_LENGTH = 6

/**
 * The stages a project deploys when it names none. `sst dev` swaps a stage's
 * functions for stubs that forward to one machine (SST: "Only use this in
 * your personal stage"), so `dev` refuses them, and any other the project
 * deploys ({@link refuseDeployedStage}).
 */
export const DEPLOY_STAGES: readonly string[] = [
	'dev',
	'stg',
	'prd',
]

/**
 * The project and infra of every `WorkersModule.register` the handlers made.
 * They must agree: one workers app, one project, one bus, one bucket.
 */
function resolveConfig(): InfraConfig {
	if (infraRegistry.length === 0) {
		throw new InfraError(
			'No WorkersModule.register({ project }) — every handler imports the workers module, and the project name prefixes every resource',
		)
	}
	const canonical = (config: InfraConfig) =>
		JSON.stringify({
			bucket: config.bucket,
			project: config.project,
			role: config.role,
			vpc: config.vpc,
		})
	const distinct = [
		...new Set(infraRegistry.map(canonical)),
	]
	if (distinct.length > 1) {
		throw new InfraError(
			'WorkersModule.register differs between handlers — share one workers module',
			distinct,
		)
	}
	return infraRegistry[0]
}

/**
 * Names AWS would refuse once the stage is known. Lengths cannot be over:
 * `awsResourceName` abbreviates past each limit. S3 reserves a few bucket
 * prefixes, and the stage leads the bucket name; its reserved suffixes
 * cannot occur, the name always ends in `-bucket`.
 */
function nameProblems(plan: InfraPlan, stage: string): string[] {
	if (plan.bucket === undefined) {
		return []
	}
	const bucket = bucketName(
		stage,
		plan.project,
		plan.bucket,
		'x'.repeat(HASH_LENGTH),
	)
	const startsWithReservedPrefix = /^(xn--|sthree-|amzn-s3-demo-)/.test(bucket)
	return startsWithReservedPrefix
		? [
				`${bucket} starts with a prefix S3 reserves — rename the stage or project`,
			]
		: []
}

/**
 * The `nestjs-events` command. Returns the exit code instead of exiting,
 * so it can be driven from tests.
 */
export async function runCli(
	argv: string[],
	workingDirectory: string,
	dependencies: CliDependencies = defaultDependencies,
): Promise<number> {
	let parsed: ReturnType<typeof parse>
	try {
		parsed = parse(argv)
	} catch (error) {
		dependencies.error((error as Error).message)
		dependencies.error(USAGE)
		return 1
	}

	const { command, values } = parsed

	if (!command || command === 'help' || values.help) {
		dependencies.log(USAGE)
		return command || values.help ? 0 : 1
	}

	try {
		switch (command) {
			case 'generate':
				await prepare(workingDirectory, values, dependencies)
				return 0
			case 'size':
				return await size(workingDirectory, values, dependencies)
			case 'diff':
			case 'deploy': {
				const stage = refuseLocalStage(requireStage(values.stage), command)
				const { plan } = await prepare(workingDirectory, values, dependencies)
				const { port, unset } = await preflight(
					plan,
					stage,
					values.region,
					dependencies,
				)
				const env = await retainedTableEnv(
					workingDirectory,
					stage,
					plan.project,
					port,
					awsEnv(values),
					dependencies,
				)
				return await sst(
					workingDirectory,
					[
						command,
						'--stage',
						stage,
					],
					{
						...env,
						[UNSET_KEYS_ENV]: unset.join(','),
					},
					dependencies,
				)
			}
			case 'remove': {
				const stage = requireStage(values.stage)
				if (!values.yes) {
					throw new InfraError(
						`remove deletes the "${stage}" stack — run again with --yes to confirm`,
					)
				}
				const env = awsEnv(values)
				const port = await dependencies.aws(values.region)
				const identity = await port.identity()
				dependencies.log(
					`Removing stage ${stage} from account ${identity.account} (${identity.region}) as ${identity.arn}`,
				)
				return await sst(
					workingDirectory,
					[
						'remove',
						'--stage',
						stage,
					],
					env,
					dependencies,
				)
			}
			case 'dev':
				return await dev(workingDirectory, values, dependencies)
			case 'local':
				return await local(workingDirectory, values, dependencies)
			default:
				throw new InfraError(`Unknown command "${command}"\n\n${USAGE}`)
		}
	} catch (error) {
		if (error instanceof InfraError) {
			dependencies.error(`✗ ${error.message}`)
			for (const detail of error.details) {
				dependencies.error(`  - ${detail}`)
			}
			return 1
		}
		throw error
	}
}

function parse(argv: string[]) {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		args: argv,
		options: {
			'allow-rendering': {
				multiple: true,
				type: 'string',
			},
			check: {
				type: 'boolean',
			},
			'env-file': {
				multiple: true,
				type: 'string',
			},
			help: {
				short: 'h',
				type: 'boolean',
			},
			'max-mb': {
				type: 'string',
			},
			'no-build': {
				type: 'boolean',
			},
			'out-dir': {
				type: 'string',
			},
			profile: {
				type: 'string',
			},
			region: {
				type: 'string',
			},
			stage: {
				type: 'string',
			},
			watch: {
				type: 'boolean',
			},
			yes: {
				type: 'boolean',
			},
		},
	})

	if (positionals.length > 1) {
		throw new InfraError(
			`Unexpected arguments: ${positionals.slice(1).join(' ')}`,
		)
	}

	return {
		command: positionals[0],
		values,
	}
}

type CliValues = ReturnType<typeof parse>['values']

/**
 * `local-<project>-…` and `e2e-<project>-…` names exist only on the emulator
 * `nestjs-events local` provisions (the developer's stack and the local E2E
 * target's); a stack of either stage on AWS would be one the publisher's
 * emulator-bus guard and `local`'s prune both treat as the emulator's.
 * `diff`, `deploy` and `dev` refuse them. `remove` does not, so a stack
 * deployed before this rule can still be taken down.
 */
function refuseLocalStage(stage: string, command: string): string {
	if (EMULATOR_STAGES.includes(stage)) {
		throw new InfraError(
			`${command} refuses the stage "${stage}" — it names a local emulator's stack (nestjs-events local: ${EMULATOR_STAGES.join(', ')}), never one on AWS. Use dev, stg, prd or your own stage`,
		)
	}
	return stage
}

function requireStage(stage: string | undefined): string {
	if (!stage) {
		throw new InfraError(
			'--stage is required — the same infra deploys to whichever stage you name',
		)
	}
	const problem = stageNameProblem(stage)
	if (problem) {
		throw new InfraError(problem)
	}
	return stage
}

/**
 * Applies --profile / --region to this process (the SDK reads them from the
 * environment) and returns the environment SST inherits, so both see the
 * same account.
 */
function awsEnv(values: CliValues): NodeJS.ProcessEnv {
	if (values.profile) {
		process.env.AWS_PROFILE = values.profile
	}
	if (values.region) {
		process.env.AWS_REGION = values.region
	}
	return {
		...process.env,
	}
}

/**
 * The names of the functions' environment, from what the repository holds:
 * the config schema the handlers import, plus the database the outbox relay
 * reads when the stack deploys it. No `.env` is needed. A developer's names
 * only the project's database, to warn about an outbox without its relay.
 */
async function environmentKeys(
	workingDirectory: string,
	root: string,
	handlers: DiscoveredHandler[],
	config: InfraConfig,
	dependencies: CliDependencies,
) {
	const variables = await declaredVariables(workingDirectory)
	const hasRelay = handlers.some(
		({ className }) => className === OUTBOX_RELAY_HANDLER,
	)
	const required = new Set([
		...variables.filter(({ optional }) => !optional).map(({ name }) => name),
		...(hasRelay
			? [
					OUTBOX_DATABASE_ENV,
				]
			: []),
	])
	const names = [
		...new Set([
			...variables.map(({ name }) => name),
			...required,
		]),
	].sort()

	const relayProblem = outboxRelayProblem(handlers, [
		...names,
		...readEnvKeys(path.join(root, '.env')),
	])
	if (relayProblem) {
		dependencies.log(`⚠ ${relayProblem}`)
	}

	return {
		isOptional: (key: string) => !required.has(key),
		keys: partitionEnvKeys(names, {
			bucket: config.bucket !== undefined,
		}),
	}
}

/**
 * Build → discover → plan: what the decorators declare, nothing written.
 * `optionalPeersOf` says which optional peers the plan keeps external; a
 * command that bundles the plan itself has no use for asking first.
 */
async function planApp(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
	optionalPeersOf: (
		entryFiles: string[],
	) => Promise<ImportedOptionalPeer[]> = async () => [],
) {
	if (!values['no-build']) {
		const packageJsonPath = path.join(workingDirectory, 'package.json')
		const hasPackageJson = existsSync(packageJsonPath)
		const scripts = hasPackageJson
			? (
					JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
						scripts?: Record<string, string>
					}
				).scripts
			: undefined
		if (scripts?.build) {
			// tsc never deletes outputs: a removed *.handler.ts would otherwise
			// survive in dist and deploy as a ghost lambda
			rmSync(path.join(workingDirectory, values['out-dir'] ?? 'dist'), {
				force: true,
				recursive: true,
			})
			const code = await dependencies.run(
				'pnpm',
				[
					'run',
					'build',
				],
				{
					env: process.env,
					workingDirectory,
				},
			)
			if (code !== 0) {
				throw new InfraError(`\`pnpm run build\` failed with exit code ${code}`)
			}
		}
	}

	const root = findWorkspaceRoot(workingDirectory)
	const handlers = await discoverHandlers(
		workingDirectory,
		values['out-dir'] ?? 'dist',
	)
	// importing the handlers ran their WorkersModule.register calls
	const config = resolveConfig()
	const { isOptional, keys } = await environmentKeys(
		workingDirectory,
		root,
		handlers,
		config,
		dependencies,
	)
	const optionalPeers = await optionalPeersOf(
		handlers.map((handler) => handler.file),
	)
	const plan = planInfra({
		config,
		domainCodes: readDomainCodes(root),
		envKeys: keys.ssm,
		externals: optionalPeers.map((peer) => peer.name),
		handlers,
		isOptional,
		isSecret: await loadSecretRule(workingDirectory),
	})

	return {
		keys,
		optionalPeers,
		plan,
	}
}

/**
 * `size`: every function's bundle, the heaviest first, and exit code 1 over
 * the limit or when one that only sends notifications renders them too.
 */
async function size(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
): Promise<number> {
	const limitMegabytes = Number(
		values['max-mb'] ?? DEFAULT_BUNDLE_LIMIT_MEGABYTES,
	)

	if (!(limitMegabytes > 0)) {
		throw new InfraError('--max-mb is a number of megabytes above zero')
	}

	const { plan } = await planApp(workingDirectory, values, dependencies)
	const esbuild = await (dependencies.local?.esbuild ?? loadEsbuild)(
		workingDirectory,
	)
	const sizes = await weighBundles(esbuild, {
		appDir: workingDirectory,
		candidates: missingOptionalPeers(workingDirectory),
		handlers: plan.handlers,
	})

	for (const bundle of sizes) {
		dependencies.log(describeBundle(bundle))
	}

	const allowRendering = values['allow-rendering'] ?? []
	const ids = plan.handlers.map(({ domain, slug }) => `${domain}-${slug}`)
	const problems = [
		...bundleProblems(sizes, {
			allowRendering,
			limitMegabytes,
		}),
		// A renamed handler would leave its exception behind, for the next one.
		...allowRendering
			.filter((id) => !ids.includes(id))
			.map((id) => `--allow-rendering ${id} names no function of this app`),
	]

	if (problems.length > 0) {
		throw new InfraError('The workers’ bundles are too heavy', problems)
	}
	dependencies.log(
		`✓ ${sizes.length} bundle(s), none over ${limitMegabytes} MB`,
	)

	return 0
}

/** {@link planApp} → render; writes the files, or compares them with --check. */
async function prepare(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
) {
	const { keys, optionalPeers, plan } = await planApp(
		workingDirectory,
		values,
		dependencies,
		(entryFiles) =>
			externalPeers(
				workingDirectory,
				entryFiles,
				dependencies.local?.esbuild ?? loadEsbuild,
			),
	)
	const files = [
		{
			content: renderGenerated(plan),
			name: GENERATED_FILE,
			overwrite: true,
		},
		{
			content: renderConfig(plan.project),
			name: 'sst.config.ts',
			overwrite: false,
		},
	]

	const stale: string[] = []
	for (const file of files) {
		const target = path.join(workingDirectory, file.name)
		const exists = existsSync(target)
		if (exists && !file.overwrite) {
			// written once and the user's to edit — but the app name is the
			// stack's identity, so it must still match the project
			const expected = `name: '${plan.project}-workers'`
			const namesTheApp = readFileSync(target, 'utf8').includes(expected)
			if (!namesTheApp) {
				throw new InfraError(
					`${file.name} does not name the app ${plan.project}-workers — set \`${expected}\` (on a deployed app, a new name means a new stack)`,
				)
			}
			continue
		}
		if (exists) {
			const isUpToDate = readFileSync(target, 'utf8') === file.content
			if (isUpToDate) {
				continue
			}
		}
		if (values.check) {
			const drift =
				exists && file.name === GENERATED_FILE
					? ` (${driftedBlocks(readFileSync(target, 'utf8'), file.content).join(', ')})`
					: exists
						? ''
						: ' (missing)'
			stale.push(`${file.name}${drift}`)
			continue
		}
		writeFileSync(target, file.content)
		dependencies.log(`✓ wrote ${file.name}`)
	}

	if (stale.length > 0) {
		throw new InfraError(
			`${stale.join(', ')} out of date with the @Handler decorators or the config schema — run \`nestjs-events generate\``,
		)
	}

	dependencies.log(
		`✓ ${plan.handlers.length} handler(s): ${plan.handlers.map((handler) => `${handler.id} [${handler.kind}]`).join(', ')}`,
	)
	dependencies.log(
		`✓ ${plan.envKeys.length} env key(s) from the workers' config schema`,
	)
	if (plan.secretKeys.length > 0) {
		dependencies.log(
			`  secret, read from SSM on each function's cold start: ${plan.secretKeys.join(', ')}`,
		)
	}
	if (keys.provided.length > 0) {
		dependencies.log(
			`  ${keys.provided.join(', ')} ${keys.provided.length === 1 ? 'comes' : 'come'} from the stack's own resources, not SSM`,
		)
	}
	if (keys.reserved.length > 0) {
		dependencies.log(
			`  skipped, reserved by Lambda: ${keys.reserved.join(', ')}`,
		)
	}
	logOptionalPeers(optionalPeers, dependencies)

	return {
		plan,
	}
}

/**
 * The optional peers every bundle keeps external: the missing ones
 * ({@link missingOptionalPeers}) a handler's bundle really imports, found
 * by bundling the entries with esbuild from the app. Without esbuild in
 * the app every missing one is kept external — harmless, an external
 * nothing imports changes no bundle.
 */
async function externalPeers(
	workingDirectory: string,
	entryFiles: string[],
	esbuildOf: (appDir: string) => Promise<Esbuild>,
): Promise<ImportedOptionalPeer[]> {
	const candidates = missingOptionalPeers(workingDirectory)
	if (candidates.length === 0) {
		return []
	}
	let esbuild: Esbuild
	try {
		esbuild = await esbuildOf(workingDirectory)
	} catch {
		return candidates.map((candidate) => ({
			...candidate,
			importedBy: [],
		}))
	}
	return bundleEntries(esbuild, {
		appDir: workingDirectory,
		candidates,
		entryFiles,
	})
}

/** Says which optional peers every bundle keeps external, and why. */
function logOptionalPeers(
	peers: ImportedOptionalPeer[],
	dependencies: CliDependencies,
) {
	for (const peer of peers) {
		const importer =
			peer.importedBy.length > 0
				? `, imported by ${peer.importedBy.join(', ')}`
				: ''
		dependencies.log(
			`  external: ${peer.name} — optional peer of ${peer.declaredBy.join(', ')}, not installed${importer}; loaded only when configured`,
		)
	}
}

/** The widest value of the variables only the deploy knows, for the size check. */
const LONGEST_FUNCTION_TIMEOUT = '900'
const LONGEST_PARAMETER_VERSION = '9999'

/**
 * Checks before SST runs: credentials work, every env key the schema requires
 * exists in SSM for the stage — the optional ones it does not hold are named
 * and come back in `unset` —, each value fits a standard parameter, and what the functions
 * carry — the plain values and where the secrets are — fits Lambda's 4 KB.
 */
async function preflight(
	plan: InfraPlan,
	stage: string,
	region: string | undefined,
	dependencies: CliDependencies,
) {
	const port = await dependencies.aws(region)
	const identity = await port.identity()
	dependencies.log(
		`→ stage ${stage} · account ${identity.account} · ${identity.region} · ${identity.arn}`,
	)

	const tooLong = nameProblems(plan, stage)
	if (tooLong.length > 0) {
		throw new InfraError(
			`Resource names AWS would reject for stage ${stage}`,
			tooLong,
		)
	}

	const prefix = ssmPrefix(plan.project, stage)
	const infraKeys = [
		...(plan.role
			? [
					INFRA_ENV_KEYS.role,
				]
			: []),
		...(plan.vpc
			? [
					INFRA_ENV_KEYS.securityGroups,
					INFRA_ENV_KEYS.subnets,
				]
			: []),
	]
	const streamKeys = streamKeysOf(plan)
	const names = [
		...plan.envKeys,
		...infraKeys,
		...streamKeys,
	].map((key) => `${prefix}/${key}`)
	const { missing, values } = names.length
		? await port.parameters(names)
		: {
				missing: [],
				values: {},
			}

	const optional = new Set(
		(plan.optionalKeys ?? []).map((key) => `${prefix}/${key}`),
	)
	const absent = missing.filter((name) => !optional.has(name))
	if (absent.length > 0) {
		throw new InfraError(
			`${absent.length} value(s) missing in SSM for stage ${stage}`,
			absent.map(
				(name) =>
					`${name} — aws ssm put-parameter --tier Standard --type ${parameterTypeOf(name, plan)} --name ${name} --value <value>`,
			),
		)
	}

	await refuseUnusedInfra(plan, prefix, port)

	const unset = missing.map((name) => name.slice(prefix.length + 1))
	if (unset.length > 0) {
		dependencies.log(
			`⚠ ${unset.length} optional value(s) not in SSM for stage ${stage} — the functions run without them, or with the schema's default: ${unset.join(', ')}`,
		)
	}

	const oversized = oversizedParameters(values)
	if (oversized.length > 0) {
		throw new InfraError(
			`${oversized.length} value(s) over the ${PARAMETER_SIZE_LIMIT} bytes of a standard SSM parameter for stage ${stage} — the advanced tier is paid and never used`,
			oversized,
		)
	}

	const malformed = infraKeys.flatMap((key) =>
		checkInfraValue(key, values[`${prefix}/${key}`] ?? '').map(
			(problem) => `${prefix}/${key}: ${problem}`,
		),
	)
	if (malformed.length > 0) {
		throw new InfraError(
			`Invalid role/VPC values in SSM for stage ${stage}`,
			malformed,
		)
	}

	const badStreams = streamKeys
		.map((key) => [
			key,
			values[`${prefix}/${key}`] ?? '',
		])
		.filter(([, value]) => !STREAM_ARN.test(value))
		.map(
			([key, value]) =>
				`${prefix}/${key}: "${value}" is not a DynamoDB stream ARN (arn:aws:dynamodb:<region>:<account>:table/<name>/stream/<label>) — the table needs StreamViewType NEW_AND_OLD_IMAGES`,
		)
	if (badStreams.length > 0) {
		throw new InfraError(
			`Invalid stream ARNs in SSM for stage ${stage}`,
			badStreams,
		)
	}

	const isSet = (key: string) => !unset.includes(key)
	const secretKeys = plan.secretKeys.filter(isSet)
	const environment: Record<string, string> = {
		[BUS_ENV_KEY]: busName(stage, plan.project),
		[FUNCTION_TIMEOUT_ENV]: LONGEST_FUNCTION_TIMEOUT,
		[IDEMPOTENCY_TABLE_ENV]: idempotencyTableName(stage, plan.project),
		...(plan.bucket !== undefined && {
			[BUCKET_ENV_KEY]: bucketName(
				stage,
				plan.project,
				plan.bucket,
				'x'.repeat(HASH_LENGTH),
			),
		}),
		...secretsEnvironment(
			prefix,
			secretKeys,
			secretKeys.map(() => LONGEST_PARAMETER_VERSION).join('.'),
		),
	}
	const plainKeys = plan.envKeys.filter(
		(key) => isSet(key) && !plan.secretKeys.includes(key),
	)
	for (const key of plainKeys) {
		environment[key] = values[`${prefix}/${key}`] ?? ''
	}
	const bytes = envSize(environment) + SST_ENV_RESERVE

	if (bytes > ENV_SIZE_LIMIT) {
		const largest = Object.entries(environment)
			.map(([key, value]) => ({
				bytes: Buffer.byteLength(key) + Buffer.byteLength(value),
				key,
			}))
			.sort((a, b) => b.bytes - a.bytes)
			.slice(0, 5)
		throw new InfraError(
			`Environment is ~${bytes} bytes, over Lambda's ${ENV_SIZE_LIMIT} (${SST_ENV_RESERVE} kept for SST's own keys)`,
			largest.map((entry) => `${entry.key}: ${entry.bytes} bytes`),
		)
	}

	dependencies.log(
		`✓ ${names.length - unset.length} SSM value(s) present · environment ~${bytes}/${ENV_SIZE_LIMIT} bytes`,
	)
	return {
		port,
		unset,
	}
}

/**
 * Refuses a stage whose role or network `@turystack/infra` wrote in SSM and
 * the workers module does not use: the stack would create a second role under
 * the same name, or functions that cannot reach the stage's database.
 */
async function refuseUnusedInfra(
	plan: InfraPlan,
	prefix: string,
	port: AwsPort,
) {
	const unused = [
		...(plan.role
			? []
			: [
					{
						key: INFRA_ENV_KEYS.role,
						option: 'role',
					},
				]),
		...(plan.vpc
			? []
			: [
					{
						key: INFRA_ENV_KEYS.subnets,
						option: 'vpc',
					},
				]),
	]
	if (unused.length === 0) {
		return
	}
	const { values } = await port.parameters(
		unused.map(({ key }) => `${prefix}/${key}`),
	)
	const problems = unused.filter(({ key }) => `${prefix}/${key}` in values)
	if (problems.length > 0) {
		throw new InfraError(
			'The stage has a role or a network the workers module does not use',
			problems.map(
				({ key, option }) =>
					`${prefix}/${key} — set infra.${option}: true in WorkersModule.register and run \`nestjs-events generate\``,
			),
		)
	}
}

/** The Pulumi type of the idempotency table in the stack's state. */
const TABLE_STATE_TYPE = 'aws:dynamodb/table:Table'

/**
 * The env `sst diff`/`deploy` run with. The idempotency table is retained
 * when its stage is removed, under a fixed name, so a stage deployed again
 * finds it in AWS but not in its state, and a plain create fails on "already
 * exists". When the table exists and the state does not hold it, the env
 * carries {@link IDEMPOTENCY_TABLE_IMPORT_ENV} and the stack adopts it
 * (Pulumi `import`); otherwise the variable is removed, whatever the shell
 * had — only this check sets it.
 */
async function retainedTableEnv(
	workingDirectory: string,
	stage: string,
	project: string,
	port: AwsPort,
	env: NodeJS.ProcessEnv,
	dependencies: CliDependencies,
): Promise<NodeJS.ProcessEnv> {
	const table = idempotencyTableName(stage, project)
	const { [IDEMPOTENCY_TABLE_IMPORT_ENV]: _ignored, ...clean } = env
	if (!(await port.tableExists(table))) {
		return clean
	}

	const state = await stateHoldsTable(
		workingDirectory,
		stage,
		table,
		clean,
		dependencies,
	)
	if (state === 'held') {
		return clean
	}
	dependencies.log(
		state === 'absent'
			? `✓ ${table} exists but not in the stage's state (retained by a removed stage) — the deploy adopts it (import)`
			: `⚠ ${table} exists and the stage's state could not be read (\`sst state export\` failed — a removed or new stage has none) — the deploy adopts it (import)`,
	)
	return {
		...clean,
		[IDEMPOTENCY_TABLE_IMPORT_ENV]: table,
	}
}

/**
 * Whether the stage's state (`sst state export`, still encrypted) holds the
 * table: `held`, `absent`, or `unknown` when the export fails or is not JSON.
 */
async function stateHoldsTable(
	workingDirectory: string,
	stage: string,
	table: string,
	env: NodeJS.ProcessEnv,
	dependencies: CliDependencies,
): Promise<'absent' | 'held' | 'unknown'> {
	const capture = dependencies.capture ?? defaultDependencies.capture
	if (!capture) {
		return 'unknown'
	}
	let result: Awaited<ReturnType<typeof capture>>
	try {
		result = await capture(
			sstBin(workingDirectory),
			[
				'state',
				'export',
				'--stage',
				stage,
			],
			{
				env,
				workingDirectory,
			},
		)
	} catch {
		return 'unknown'
	}
	if (result.code !== 0) {
		return 'unknown'
	}
	// SST may print a line before the JSON
	const start = result.stdout.indexOf('{')
	if (start < 0) {
		return 'unknown'
	}
	let parsed: unknown
	try {
		parsed = JSON.parse(result.stdout.slice(start))
	} catch {
		return 'unknown'
	}
	return holdsTable(parsed, table) ? 'held' : 'absent'
}

/** Walks a state export for the table resource by its id (the table name). */
function holdsTable(value: unknown, table: string): boolean {
	if (Array.isArray(value)) {
		return value.some((item) => holdsTable(item, table))
	}
	if (value === null || typeof value !== 'object') {
		return false
	}
	const record = value as Record<string, unknown>
	if (record.type === TABLE_STATE_TYPE && record.id === table) {
		return true
	}
	return Object.values(record).some((item) => holdsTable(item, table))
}

/**
 * SSM type to create a missing key with: lists for the VPC, encrypted for the
 * plan's secrets, plain for the rest.
 */
function parameterTypeOf(name: string, plan: InfraPlan) {
	const isSubnets = name.endsWith(`/${INFRA_ENV_KEYS.subnets}`)
	if (isSubnets) {
		return 'StringList'
	}
	const isSecurityGroups = name.endsWith(`/${INFRA_ENV_KEYS.securityGroups}`)
	if (isSecurityGroups) {
		return 'StringList'
	}
	const isSecret = plan.secretKeys.includes(name.split('/').at(-1) ?? '')
	return isSecret ? 'SecureString' : 'String'
}

const ROLE_ARN = /^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@-]+$/
const STREAM_ARN =
	/^arn:aws[a-z-]*:dynamodb:[a-z0-9-]+:\d{12}:table\/[\w.-]+\/stream\/\S+$/
const SUBNET = /^subnet-[0-9a-f]+$/
const SECURITY_GROUP = /^sg-[0-9a-f]+$/

/** Problems with one role/VPC value — caught here instead of mid-deploy. */
function checkInfraValue(key: string, value: string): string[] {
	if (key === INFRA_ENV_KEYS.role) {
		const isRoleArn = ROLE_ARN.test(value)
		return isRoleArn
			? []
			: [
					`"${value}" is not an IAM role ARN without a path (arn:aws:iam::<account>:role/<name>) — SST reads the name after the first "/"`,
				]
	}
	const pattern = key === INFRA_ENV_KEYS.subnets ? SUBNET : SECURITY_GROUP
	const items = value.split(',').map((item) => item.trim())
	const bad = items.filter((item) => !pattern.test(item))
	return bad.length > 0 || items.length === 0
		? [
				`expected a comma-separated StringList of ${key === INFRA_ENV_KEYS.subnets ? 'subnet-…' : 'sg-…'} ids, got "${value}"`,
			]
		: []
}

/**
 * The watcher beside `sst dev`: the app's `build:watch` script when it
 * has one, otherwise `tsc --watch` on `tsconfig.build.json` (or
 * `tsconfig.json`). The handlers point at the compiled `dist`, which SST
 * rebuilds from when it changes.
 */
export function watchCommandOf(workingDirectory: string): {
	command: string
	commandArguments: string[]
} {
	const packageJsonPath = path.join(workingDirectory, 'package.json')
	const scripts = existsSync(packageJsonPath)
		? (
				JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
					scripts?: Record<string, string>
				}
			).scripts
		: undefined
	if (scripts?.['build:watch']) {
		return {
			command: 'pnpm',
			commandArguments: [
				'run',
				'build:watch',
			],
		}
	}
	const project = existsSync(path.join(workingDirectory, 'tsconfig.build.json'))
		? 'tsconfig.build.json'
		: 'tsconfig.json'
	return {
		command: 'pnpm',
		commandArguments: [
			'exec',
			'tsc',
			'--watch',
			'--preserveWatchOutput',
			'-p',
			project,
		],
	}
}

/**
 * `nestjs-events dev --stage <yours>`: SST's dev mode for the workers app.
 * Generates the stack (building once), checks the credentials, that the
 * project does not deploy the stage, and the stream ARNs, then runs `tsc --watch` beside `sst dev --mode=mono` (one
 * output stream, which the watcher shares). SST deploys the stage with each
 * function as a stub that forwards its invocations to this machine, where the
 * handler runs with `SST_DEV` set and reads the root `.env`
 * (`DATABASE_URL` on localhost); the stack gives it nothing from SSM. The
 * watcher stops when `sst dev` exits.
 */
async function dev(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
): Promise<number> {
	const stage = refuseLocalStage(requireStage(values.stage), 'dev')
	if (DEPLOY_STAGES.includes(stage)) {
		throw new InfraError(
			`dev runs on your own stage, not ${stage} — sst dev replaces a stage's functions with stubs that forward to this machine. Use --stage <your name> (at most 12 lowercase letters and digits)`,
		)
	}
	const { plan } = await prepare(workingDirectory, values, dependencies)
	const env = awsEnv(values)
	const port = await dependencies.aws(values.region)
	const identity = await port.identity()
	await refuseDeployedStage(plan, stage, port)
	dependencies.log(
		`→ sst dev · stage ${stage} · account ${identity.account} · ${identity.region} · ${identity.arn}`,
	)
	const tooLong = nameProblems(plan, stage)
	if (tooLong.length > 0) {
		throw new InfraError(
			`Resource names AWS would reject for stage ${stage}`,
			tooLong,
		)
	}
	// the stream ARNs are the only values a developer's stage reads from SSM
	const streamKeys = streamKeysOf(plan).map(
		(key) => `${ssmPrefix(plan.project, stage)}/${key}`,
	)
	if (streamKeys.length > 0) {
		const { missing } = await port.parameters(streamKeys)
		if (missing.length > 0) {
			throw new InfraError(
				`${missing.length} stream ARN(s) missing in SSM for stage ${stage}`,
				missing.map(
					(name) =>
						`${name} — aws ssm put-parameter --tier Standard --type String --name ${name} --value <stream ARN>`,
				),
			)
		}
	}
	const bin = sstBin(workingDirectory)
	const watch = watchCommandOf(workingDirectory)
	const watcher = dependencies.start(watch.command, watch.commandArguments, {
		env: process.env,
		workingDirectory,
	})
	try {
		return await dependencies.run(
			bin,
			[
				'dev',
				'--stage',
				stage,
				'--mode=mono',
			],
			{
				env,
				workingDirectory,
			},
		)
	} finally {
		watcher.stop()
	}
}

/**
 * A project names its own stages (`qa`), which read like a developer's. What
 * tells them apart is the workers' role: `@turystack/infra` writes it in
 * every stage it provisions, and nothing provisions a developer's.
 */
async function refuseDeployedStage(
	plan: InfraPlan,
	stage: string,
	port: AwsPort,
): Promise<void> {
	const { missing } = await port.parameters([
		`${ssmPrefix(plan.project, stage)}/${INFRA_ENV_KEYS.role}`,
	])
	if (missing.length === 0) {
		throw new InfraError(
			`dev runs on your own stage, and ${stage} is one the project deploys — sst dev replaces its functions with stubs that forward to this machine. Use --stage <your name>`,
		)
	}
}

/** The workers app's own `sst`, refused when it is not installed. */
function sstBin(workingDirectory: string): string {
	const bin = path.join(workingDirectory, 'node_modules', '.bin', 'sst')
	const isInstalled = existsSync(bin)
	if (!isInstalled) {
		throw new InfraError(
			'sst is not installed in the workers app — add it as a devDependency',
		)
	}
	return bin
}

/**
 * `nestjs-events local --stage <name>`: the stack `deploy` would create,
 * created instead on the local emulator at `AWS_ENDPOINT_URL` — refused
 * before anything else runs unless {@link localTarget} accepts the
 * endpoint and the keys. Builds, discovers and plans like `generate` (but
 * writes no file), bundles each handler as SST does into `<entry>.mjs`,
 * then creates or updates every resource, named by the deploy's own name
 * functions, and prints a table of them. The functions' values come from
 * the env files (`--env-file`, default the root `.env`) — the plain ones in
 * their environment, the secrets in the emulator's SSM, where they read them
 * on their cold start — and the bus name from the stack, as deployed. `--watch` rebuilds on a change under `src/`
 * and updates the code of the functions whose bundle changed.
 */
async function local(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
): Promise<number> {
	const target = localTarget(process.env)
	const localDependencies = {
		...defaultLocalDependencies,
		...dependencies.local,
	}
	const resolved = await resolveEmulatorHost(
		target.endpoint,
		localDependencies.lookup,
	)
	if (resolved.problem !== undefined) {
		throw new InfraError(`AWS_ENDPOINT_URL ${resolved.problem}`)
	}
	// pinned: every client connects to what was checked, never re-resolving
	if (resolved.addresses) {
		target.addresses = resolved.addresses
	}
	const stage = requireStage(values.stage)
	if (DEPLOY_STAGES.includes(stage)) {
		throw new InfraError(
			`local runs on a stage of its own (local, or your name), not ${stage} — the emulator's resources must never carry a deployed stage's names`,
		)
	}
	const lock = acquireLocalLock({
		endpoint: target.endpoint,
		workingDirectory,
		...(localDependencies.lockDirectory && {
			directory: localDependencies.lockDirectory,
		}),
	})
	try {
		return await provisionOnEmulator(
			workingDirectory,
			values,
			dependencies,
			localDependencies,
			target,
			stage,
		)
	} finally {
		lock.release()
	}
}

/** `local` after its guards, under the emulator's lock: build, plan, provision, prune, watch. */
async function provisionOnEmulator(
	workingDirectory: string,
	values: CliValues,
	dependencies: CliDependencies,
	localDependencies: LocalDependencies,
	target: LocalTarget,
	stage: string,
): Promise<number> {
	const outDir = values['out-dir'] ?? 'dist'

	if (!values['no-build']) {
		const hasBuild = existsSync(path.join(workingDirectory, 'package.json'))
			? Boolean(
					(
						JSON.parse(
							readFileSync(path.join(workingDirectory, 'package.json'), 'utf8'),
						) as {
							scripts?: Record<string, string>
						}
					).scripts?.build,
				)
			: false
		if (hasBuild) {
			// as `generate`: a removed *.handler.ts must not survive in dist
			rmSync(path.join(workingDirectory, outDir), {
				force: true,
				recursive: true,
			})
			const code = await dependencies.run(
				'pnpm',
				[
					'run',
					'build',
				],
				{
					env: process.env,
					workingDirectory,
				},
			)
			if (code !== 0) {
				throw new InfraError(`\`pnpm run build\` failed with exit code ${code}`)
			}
		}
	}

	const root = findWorkspaceRoot(workingDirectory)
	const handlers = await discoverHandlers(workingDirectory, outDir)
	const config = resolveConfig()
	const { isOptional, keys } = await environmentKeys(
		workingDirectory,
		root,
		handlers,
		config,
		dependencies,
	)
	const esbuild = await localDependencies.esbuild(workingDirectory)
	const isSecret = await loadSecretRule(workingDirectory)
	const domainCodes = readDomainCodes(root)
	const plan = planInfra({
		config,
		domainCodes,
		envKeys: keys.ssm,
		handlers,
		isOptional,
		isSecret,
	})
	const { resources, skipped } = localPlan(plan, stage)
	const functions = resources.flatMap((resource) =>
		resource.type === 'function'
			? [
					resource,
				]
			: [],
	)
	const zips = new Map<string, Uint8Array>()
	const bundleAll = (entryFiles: string[]) =>
		bundleEntries(
			esbuild,
			{
				appDir: workingDirectory,
				candidates: missingOptionalPeers(workingDirectory),
				entryFiles,
			},
			({ contents, entryFile }) => {
				const resource = functions.find((item) => item.entryFile === entryFile)

				if (resource) {
					zips.set(resource.name, zipOneFile(`${resource.entry}.mjs`, contents))
				}
			},
		)
	// also the handlers the emulator does not run: a bundle that fails, or an
	// optional peer only they import, is told before the deploy
	const optionalPeers = await bundleAll(plan.handlers.map(entryFileOf))
	dependencies.log(
		`✓ ${plan.handlers.length} handler(s): ${plan.handlers.map((handler) => `${handler.id} [${handler.kind}]`).join(', ')}`,
	)
	logOptionalPeers(optionalPeers, dependencies)

	const envFiles = (
		values['env-file'] ?? [
			path.join(root, '.env'),
		]
	).map((file) => path.resolve(workingDirectory, file))
	const environment = localEnvironment(plan, stage, envFiles, isSecret)
	dependencies.log(
		`✓ environment: ${Object.keys(environment.environment).length} key(s) from ${envFiles.map((file) => path.relative(workingDirectory, file) || file).join(' + ')} (values masked)`,
	)
	for (const line of maskedEnvironmentLines(environment.environment)) {
		dependencies.log(line)
	}
	if (Object.keys(environment.secrets).length > 0) {
		dependencies.log(
			`  secret, read from the emulator's SSM on each function's cold start: ${Object.keys(environment.secrets).join(', ')}`,
		)
	}
	if (environment.missing.length > 0) {
		dependencies.log(
			`  no value in the env files, left unset: ${environment.missing.join(', ')}`,
		)
	}
	if (environment.undeclared.length > 0) {
		dependencies.log(
			`  not in the workers' config schema, never given to a function: ${environment.undeclared.join(', ')}`,
		)
	}
	if (environment.skipped.length > 0) {
		dependencies.log(
			`  never given to a function (AWS_*, Lambda-reserved, role/VPC): ${environment.skipped.join(', ')}`,
		)
	}

	for (const item of skipped) {
		dependencies.log(`  not provisioned: ${item.handler} — ${item.reason}`)
	}

	dependencies.log(
		`✓ bundled ${functions.length} function(s): ${functions.map((resource) => `${resource.entry}.mjs (${localHandlerString(resource.entry)})`).join(', ')}`,
	)

	const port = await localDependencies.port(target, workingDirectory)
	const identity = await port.identity()
	dependencies.log(
		`→ local · stage ${stage} · ${target.endpoint} · ${target.region} · account ${identity.account}`,
	)
	const rows = [
		...(await provisionLocal({
			environment: environment.environment,
			owner: namePrefix(plan.project, stage),
			port,
			resources,
			secrets: {
				prefix: ssmPrefix(plan.project, stage),
				values: environment.secrets,
			},
			zips,
		})),
		...(await pruneLocal({
			owner: namePrefix(plan.project, stage),
			port,
			prefix: `${namePrefix(plan.project, stage)}-`,
			resources,
		})),
	]
	for (const line of formatRows(rows)) {
		dependencies.log(line)
	}

	if (!values.watch) {
		return 0
	}

	let running = false
	let again = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const update = async () => {
		if (running) {
			again = true
			return
		}
		running = true
		try {
			const code = await dependencies.run(
				'pnpm',
				[
					'run',
					'build',
				],
				{
					env: process.env,
					workingDirectory,
				},
			)
			if (code !== 0) {
				dependencies.error('✗ build failed — fix it and save again')
				return
			}
			await bundleAll(functions.map((resource) => resource.entryFile))
			for (const resource of functions) {
				const result = await port.updateCode(
					resource.name,
					zips.get(resource.name) as Uint8Array,
				)
				if (result.action === 'updated') {
					dependencies.log(`✓ updated ${resource.name}`)
				}
			}
		} catch (error) {
			dependencies.error(`✗ ${(error as Error).message}`)
		} finally {
			running = false
			if (again) {
				again = false
				void update()
			}
		}
	}
	const watcher = localDependencies.watch(
		path.join(workingDirectory, 'src'),
		() => {
			clearTimeout(timer)
			timer = setTimeout(() => void update(), 300)
		},
	)
	dependencies.log(
		'… watching src/ — a save rebuilds and updates the changed functions; a new or removed handler needs a new run. Ctrl-C stops',
	)
	await localDependencies.untilStopped()
	clearTimeout(timer)
	watcher.close()
	return 0
}

async function sst(
	workingDirectory: string,
	commandArguments: string[],
	env: NodeJS.ProcessEnv,
	dependencies: CliDependencies,
) {
	const bin = sstBin(workingDirectory)
	return dependencies.run(bin, commandArguments, {
		env,
		workingDirectory,
	})
}
