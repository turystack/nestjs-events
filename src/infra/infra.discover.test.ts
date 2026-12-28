import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { discoverHandlers } from '@/infra/infra.discover.js'
import { InfraError } from '@/infra/infra.errors.js'
import {
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'

/**
 * Fixture approach: each temp `*.handler.js` imports the real decorator by
 * its absolute source path and applies it as a plain function call (no
 * decorator syntax in `.js`). Vitest's module runner intercepts the dynamic
 * `import()` in `discoverHandlers`, so the temp file is transformed like any
 * other module and its import of the `.ts` source resolves. The decorator
 * writes to the `Symbol.for` registry on `globalThis` — the same one the test
 * reads — which is exactly the property production relies on (the app's
 * compiled handlers and the CLI may hold separate copies of the package).
 */
const DECORATOR = path.resolve(
	import.meta.dirname,
	'../workers/workers.decorator.ts',
)

/** A compiled-looking lambda entry registering `classes`. */
function entrySource(
	classes: {
		infra?: unknown
		name: string
		options?: unknown
		source: string
	}[],
	exportHandler = true,
): string {
	return [
		`import { Handler } from ${JSON.stringify(DECORATOR)}`,
		...classes.map(
			({ infra, name, options, source }) =>
				`class ${name} { async execute() {} }\nHandler(${JSON.stringify(source)}, ${JSON.stringify(options ?? {})}, ${JSON.stringify(infra)})(${name})`,
		),
		exportHandler ? 'export const handler = async () => undefined' : '',
	].join('\n')
}

let app: string

beforeEach(() => {
	app = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-discover-'))
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

afterEach(() => {
	rmSync(app, {
		force: true,
		recursive: true,
	})
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

function write(relative: string, content: string) {
	const file = path.join(app, relative)
	mkdirSync(path.dirname(file), {
		recursive: true,
	})
	writeFileSync(file, content)
}

async function discoveryProblems(outDir?: string): Promise<string[]> {
	const error = await discoverHandlers(app, outDir).catch(
		(caught: unknown) => caught,
	)
	expect(error).toBeInstanceOf(InfraError)
	expect((error as InfraError).message).toBe('Handler discovery failed')
	return (error as InfraError).details
}

describe('discoverHandlers', () => {
	it('pairs an entry with the one @Handler it registers', async () => {
		write(
			'dist/orders/reserve.handler.js',
			entrySource([
				{
					infra: {
						queue: {
							maxConcurrency: 5,
						},
					},
					name: 'ReserveStock',
					options: {
						event: {
							name: 'order.created',
							schema: {},
						},
					},
					source: 'eventbridge-sqs',
				},
			]),
		)

		const discovered = await discoverHandlers(app)

		expect(discovered).toEqual([
			{
				className: 'ReserveStock',
				file: 'dist/orders/reserve.handler.js',
				metadata: {
					event: 'order.created',
					infra: {
						queue: {
							maxConcurrency: 5,
						},
					},
					schema: {},
					source: 'eventbridge-sqs',
				},
			},
		])
	})

	it('walks nested directories and returns entries sorted by path', async () => {
		write(
			'dist/z.handler.js',
			entrySource([
				{
					name: 'Zed',
					source: 'SQS',
				},
			]),
		)
		write(
			'dist/a/b/deep.handler.js',
			entrySource([
				{
					name: 'Deep',
					source: 'SQS',
				},
			]),
		)
		write(
			'dist/a/top.handler.js',
			entrySource([
				{
					name: 'Top',
					source: 'SQS',
				},
			]),
		)

		const discovered = await discoverHandlers(app)

		expect(
			discovered.map(({ className, file }) => [
				file,
				className,
			]),
		).toEqual([
			[
				'dist/a/b/deep.handler.js',
				'Deep',
			],
			[
				'dist/a/top.handler.js',
				'Top',
			],
			[
				'dist/z.handler.js',
				'Zed',
			],
		])
	})

	it('ignores files that are not *.handler.js', async () => {
		write(
			'dist/main.handler.js',
			entrySource([
				{
					name: 'Main',
					source: 'SQS',
				},
			]),
		)
		// would register a second class, or fail to import, if it were loaded
		write(
			'dist/other.js',
			entrySource([
				{
					name: 'Other',
					source: 'SQS',
				},
			]),
		)
		write('dist/main.handler.js.map', '{}')
		write('dist/main.handler.d.ts', 'export {}')
		write('dist/broken.handler.ts', 'this is not javascript')

		const discovered = await discoverHandlers(app)

		expect(discovered.map(({ className }) => className)).toEqual([
			'Main',
		])
	})

	it('scans a custom out dir', async () => {
		write(
			'build/x.handler.js',
			entrySource([
				{
					name: 'Custom',
					source: 'SQS',
				},
			]),
		)

		const discovered = await discoverHandlers(app, 'build')

		expect(discovered[0].file).toBe('build/x.handler.js')
	})

	it('requires the handler export', async () => {
		write(
			'dist/x.handler.js',
			entrySource(
				[
					{
						name: 'NoExport',
						source: 'SQS',
					},
				],
				false,
			),
		)

		expect(await discoveryProblems()).toEqual([
			'dist/x.handler.js: no `export const handler = Serverless.create(...)` — SST invokes that export',
		])
	})

	it('rejects an entry that registers no @Handler', async () => {
		write('dist/x.handler.js', entrySource([]))

		expect(await discoveryProblems()).toEqual([
			'dist/x.handler.js: registered 0 @Handler classes, expected exactly 1 per lambda entry',
		])
	})

	it('rejects an entry that registers two @Handler classes', async () => {
		write(
			'dist/x.handler.js',
			entrySource([
				{
					name: 'First',
					source: 'SQS',
				},
				{
					name: 'Second',
					source: 'SNS',
				},
			]),
		)

		expect(await discoveryProblems()).toEqual([
			'dist/x.handler.js: registered 2 @Handler classes, expected exactly 1 per lambda entry',
		])
	})

	it('reports every broken entry at once', async () => {
		write('dist/a.handler.js', entrySource([], false))
		write(
			'dist/b.handler.js',
			entrySource([
				{
					name: 'Fine',
					source: 'SQS',
				},
			]),
		)
		write('dist/c.handler.js', entrySource([]))

		expect(await discoveryProblems()).toEqual([
			'dist/a.handler.js: no `export const handler = Serverless.create(...)` — SST invokes that export',
			'dist/a.handler.js: registered 0 @Handler classes, expected exactly 1 per lambda entry',
			'dist/c.handler.js: registered 0 @Handler classes, expected exactly 1 per lambda entry',
		])
	})

	it('ignores handlers registered before discovery started', async () => {
		// a handler already in the registry (another import, a previous run)
		// must not be attributed to the first entry
		class Preexisting {
			async execute() {}
		}
		handlerRegistry.add(Preexisting as never)
		write(
			'dist/x.handler.js',
			entrySource([
				{
					name: 'Fresh',
					source: 'SQS',
				},
			]),
		)

		const discovered = await discoverHandlers(app)

		expect(discovered.map(({ className }) => className)).toEqual([
			'Fresh',
		])
	})

	// BUG infra.discover.ts:58-66 — entries are attributed by diffing the
	// registry around `import()`, but ES modules are cached per process: a
	// second discovery of the same dist (the exported discoverHandlers/runCli
	// called twice, e.g. from a watch script) re-imports nothing and reports
	// "registered 0 @Handler classes" for every entry. Recovering the class
	// from the cached module (or a per-file registry) would make it idempotent.
	it('discovers the same dist twice in one process', async () => {
		write(
			'dist/x.handler.js',
			entrySource([
				{
					name: 'Twice',
					source: 'SQS',
				},
			]),
		)

		await discoverHandlers(app)
		const again = await discoverHandlers(app)

		expect(again.map(({ className }) => className)).toEqual([
			'Twice',
		])
	})

	it('throws an InfraError when the out dir does not exist', async () => {
		await expect(discoverHandlers(app)).rejects.toThrow(InfraError)
		await expect(discoverHandlers(app)).rejects.toThrow(
			`No dist/ in ${app} — build the workers app first (the CLI runs \`pnpm build\` unless --no-build)`,
		)
	})

	it('throws an InfraError when the out dir has no entries', async () => {
		write('dist/main.js', 'export {}')

		await expect(discoverHandlers(app)).rejects.toThrow(
			'No *.handler.js under dist/ — name lambda entries *.handler.ts',
		)
	})
})
