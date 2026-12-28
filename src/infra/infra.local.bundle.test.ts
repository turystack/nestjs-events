import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	BUNDLE_BANNER,
	BUNDLE_BATCH_SIZE,
	bundleEntries,
	type EntryBundle,
	type Esbuild,
	loadEsbuild,
	missingOptionalPeers,
	singleCopyOfLibraries,
	zipOneFile,
} from '@/infra/infra.local.bundle.js'
import { NEST_OPTIONAL_EXTERNALS } from '@/infra/infra.render.js'

/** The one entry of a zip, read back by its local header. */
function unzipOne(zip: Uint8Array) {
	const buffer = Buffer.from(zip)
	expect(buffer.readUInt32LE(0)).toBe(0x04034b50)
	const method = buffer.readUInt16LE(8)
	const crc = buffer.readUInt32LE(14)
	const compressedSize = buffer.readUInt32LE(18)
	const nameLength = buffer.readUInt16LE(26)
	const extraLength = buffer.readUInt16LE(28)
	const name = buffer.subarray(30, 30 + nameLength).toString('utf8')
	const start = 30 + nameLength + extraLength
	const data = zlib.inflateRawSync(
		buffer.subarray(start, start + compressedSize),
	)
	return {
		crc,
		data,
		method,
		name,
	}
}

describe('zipOneFile', () => {
	it('holds the bundle under its module name, deflated, with its CRC', () => {
		const content = Buffer.from(
			'export const handler = async () => 1\n'.repeat(50),
		)
		const entry = unzipOne(zipOneFile('eml-send-email.mjs', content))
		expect(entry.name).toBe('eml-send-email.mjs')
		expect(entry.method).toBe(8)
		expect(entry.data.equals(content)).toBe(true)
		expect(entry.crc).toBe(zlib.crc32(content))
	})

	it('is byte-identical for the same content — an unchanged bundle keeps its CodeSha256', () => {
		const content = Buffer.from('same')
		expect(Buffer.from(zipOneFile('a.mjs', content))).toEqual(
			Buffer.from(zipOneFile('a.mjs', content)),
		)
	})

	it('ends with one central directory record pointing at the entry', () => {
		const zip = Buffer.from(zipOneFile('a.mjs', Buffer.from('x')))
		const end = zip.subarray(zip.length - 22)
		expect(end.readUInt32LE(0)).toBe(0x06054b50)
		expect(end.readUInt16LE(10)).toBe(1)
		const centralOffset = end.readUInt32LE(16)
		expect(zip.readUInt32LE(centralOffset)).toBe(0x02014b50)
	})
})

describe('missingOptionalPeers', () => {
	let root: string
	let app: string

	/** A package under `<dir>/node_modules/<name>`. */
	function install(
		directory: string,
		name: string,
		manifest: Record<string, unknown> = {},
	) {
		const target = path.join(directory, 'node_modules', name)
		mkdirSync(target, {
			recursive: true,
		})
		writeFileSync(
			path.join(target, 'package.json'),
			JSON.stringify({
				name,
				...manifest,
			}),
		)
		return target
	}

	beforeEach(() => {
		root = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-peers-'))
		app = path.join(root, 'apps', 'workers')
		mkdirSync(app, {
			recursive: true,
		})
	})

	afterEach(() => {
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	it('lists the optional peers of the runtime tree nothing installed, with who declares them', () => {
		writeFileSync(
			path.join(app, 'package.json'),
			JSON.stringify({
				dependencies: {
					'@acme/email': '1',
					'@acme/translator': '1',
				},
				devDependencies: {
					'test-runner': '1',
				},
			}),
		)
		install(app, '@acme/email', {
			dependencies: {
				'mail-core': '1',
			},
			peerDependencies: {
				nodemailer: '>=10',
			},
			peerDependenciesMeta: {
				nodemailer: {
					optional: true,
				},
			},
		})
		install(app, 'mail-core', {
			peerDependenciesMeta: {
				'pg-native': {
					optional: true,
				},
			},
		})
		install(app, '@acme/translator', {
			peerDependenciesMeta: {
				'@nestjs/microservices': {
					optional: true,
				},
				'ai-sdk': {
					optional: true,
				},
			},
		})
		// installed in the app: resolvable, so bundled — never external
		install(app, 'ai-sdk')
		// a devDependency's optional peers never reach a bundle
		install(app, 'test-runner', {
			peerDependenciesMeta: {
				'browser-runner': {
					optional: true,
				},
			},
		})

		expect(missingOptionalPeers(app)).toEqual([
			{
				declaredBy: [
					'@acme/email',
				],
				name: 'nodemailer',
			},
			{
				declaredBy: [
					'mail-core',
				],
				name: 'pg-native',
			},
		])
	})

	it('names every package that declares a peer once, and none a package requires or can resolve', () => {
		writeFileSync(
			path.join(app, 'package.json'),
			JSON.stringify({
				dependencies: {
					'@acme/audit': '1',
					'@acme/email': '1',
					'@acme/gone': '1',
				},
			}),
		)
		const peers = {
			peerDependenciesMeta: {
				nodemailer: {
					optional: true,
				},
				'pg-native': {
					optional: true,
				},
				react: {
					optional: false,
				},
			},
		}

		// both reach `shared`: walked once
		for (const name of [
			'@acme/email',
			'@acme/audit',
		]) {
			install(app, name, {
				...peers,
				dependencies: {
					shared: '1',
				},
			})
		}
		install(app, 'shared', {
			name: undefined,
			optionalDependencies: {
				'@acme/email': '1',
			},
			peerDependenciesMeta: {
				'aws-crt': {
					optional: true,
				},
				bufferutil: {
					optional: true,
				},
			},
		})
		// only one declaring package can resolve it: enough to bundle it
		install(path.join(app, 'node_modules', '@acme/audit'), 'pg-native')

		expect(missingOptionalPeers(app)).toEqual([
			{
				declaredBy: [
					'shared',
				],
				name: 'aws-crt',
			},
			{
				declaredBy: [
					'shared',
				],
				name: 'bufferutil',
			},
			{
				declaredBy: [
					'@acme/audit',
					'@acme/email',
				],
				name: 'nodemailer',
			},
		])
	})

	it('is empty for an app with no package.json', () => {
		expect(missingOptionalPeers(app)).toEqual([])
	})
})

describe('bundleEntries', () => {
	const NODEMAILER = {
		declaredBy: [
			'@acme/email',
		],
		name: 'nodemailer',
	}
	const MYSQL = {
		declaredBy: [
			'drizzle-orm',
		],
		name: 'mysql2',
	}

	type Inputs = NonNullable<
		Awaited<ReturnType<Esbuild['build']>>['metafile']
	>['inputs']

	/** An esbuild whose bundle of an entry is the entry's path; `broken` ones fail their batch. */
	function fakeEsbuild(inputs: Inputs = {}, broken: string[] = []) {
		const build = vi.fn(async (options: Record<string, unknown>) => {
			const entries = Object.entries(
				options.entryPoints as Record<string, string>,
			).map(
				([name, file]) =>
					[
						name,
						path.relative('/app', file),
					] as const,
			)
			const failing = entries.filter(([, file]) => broken.includes(file))

			if (failing.length > 0) {
				throw Object.assign(new Error('Build failed'), {
					errors: failing.map(([, file]) => ({
						text: `Could not resolve "nowhere" of ${file}`,
					})),
				})
			}

			return {
				errors: [],
				metafile: {
					inputs,
					outputs: Object.fromEntries(
						entries.map(([name, file]) => [
							`bundles/${name}.js`,
							{
								bytes: file.length,
								entryPoint: file,
								inputs: {},
							},
						]),
					),
				},
				// esbuild promises no order
				outputFiles: entries
					.map(([name, file]) => ({
						contents: Buffer.from(file),
						path: `/app/bundles/${name}.js`,
					}))
					.reverse(),
				warnings: [],
			}
		})

		return {
			build,
		}
	}

	it('bundles as the deploy does: ESM for Node 24, SST’s banner, Nest’s optional packages and the candidates external', async () => {
		const esbuild = fakeEsbuild()

		await bundleEntries(esbuild, {
			appDir: '/app',
			candidates: [
				NODEMAILER,
			],
			entryFiles: [
				'dist/email/send-email.handler.js',
			],
		})
		expect(esbuild.build).toHaveBeenCalledWith(
			expect.objectContaining({
				banner: {
					js: BUNDLE_BANNER,
				},
				bundle: true,
				entryPoints: {
					0: path.join('/app', 'dist/email/send-email.handler.js'),
				},
				external: [
					...NEST_OPTIONAL_EXTERNALS,
					'nodemailer',
				],
				format: 'esm',
				metafile: true,
				minify: false,
				platform: 'node',
				target: 'node24',
				write: false,
			}),
		)
		expect(esbuild.build.mock.calls[0][0]).not.toHaveProperty('splitting')
	})

	it('bundles each entry once, in batches, and hands over each with its own content', async () => {
		const esbuild = fakeEsbuild()
		const entryFiles = Array.from(
			{
				length: BUNDLE_BATCH_SIZE + 2,
			},
			(_, index) => `dist/${index}/same-name.handler.js`,
		)
		const bundles: EntryBundle[] = []

		await bundleEntries(
			esbuild,
			{
				appDir: '/app',
				candidates: [],
				entryFiles,
			},
			(bundle) => bundles.push(bundle),
		)
		expect(
			esbuild.build.mock.calls.map(
				([options]) => Object.keys(options.entryPoints as object).length,
			),
		).toEqual([
			BUNDLE_BATCH_SIZE,
			2,
		])
		expect(bundles.map((bundle) => bundle.entryFile)).toEqual(entryFiles)
		expect(
			bundles.map((bundle) => Buffer.from(bundle.contents).toString()),
		).toEqual(entryFiles)
	})

	it('names the entry that failed in a batch, with its errors alone', async () => {
		await expect(
			bundleEntries(
				fakeEsbuild({}, [
					'dist/b.handler.js',
					'dist/c.handler.js',
				]),
				{
					appDir: '/app',
					candidates: [],
					entryFiles: [
						'dist/a.handler.js',
						'dist/b.handler.js',
						'dist/c.handler.js',
					],
				},
			),
		).rejects.toMatchObject({
			details: [
				'Could not resolve "nowhere" of dist/b.handler.js',
			],
			message: 'Bundling dist/b.handler.js failed',
		})
	})

	it.each([
		[
			'no file',
			{},
		],
		[
			'no metafile',
			{
				outputFiles: [
					{
						contents: Buffer.from('x'),
						path: '/app/bundles/0.js',
					},
				],
			},
		],
	])('refuses a build that answers %s for an entry', async (_case, answer) => {
		await expect(
			bundleEntries(
				{
					build: async () => ({
						errors: [],
						warnings: [],
						...answer,
					}),
				},
				{
					appDir: '/app',
					candidates: [],
					entryFiles: [
						'dist/a.handler.js',
					],
				},
			),
		).rejects.toThrow('Bundling dist/a.handler.js produced no output')
	})

	it('keeps the class names of a minified bundle, and finds a scoped peer by its package', async () => {
		const SCOPED = {
			declaredBy: [
				'@acme/files',
			],
			name: '@acme/native',
		}
		const esbuild = fakeEsbuild({
			'dist/a.handler.js': {
				imports: [
					{
						external: true,
						path: '@acme/native/build/binding',
					},
				],
			},
		})

		expect(
			await bundleEntries(esbuild, {
				appDir: '/app',
				candidates: [
					SCOPED,
				],
				entryFiles: [
					'dist/a.handler.js',
				],
				minify: true,
			}),
		).toEqual([
			{
				...SCOPED,
				importedBy: [
					'dist/a.handler.js',
				],
			},
		])
		expect(esbuild.build).toHaveBeenCalledWith(
			expect.objectContaining({
				keepNames: true,
				minify: true,
			}),
		)
	})

	it('names the whole batch when no entry fails alone', async () => {
		const { build } = fakeEsbuild()
		const outOfMemory: Esbuild = {
			build: async (options) => {
				if (Object.keys(options.entryPoints as object).length > 1) {
					throw new Error('The service was stopped')
				}
				return build(options)
			},
		}

		await expect(
			bundleEntries(outOfMemory, {
				appDir: '/app',
				candidates: [],
				entryFiles: [
					'dist/a.handler.js',
					'dist/b.handler.js',
				],
			}),
		).rejects.toMatchObject({
			details: [
				'The service was stopped',
			],
			message: 'Bundling dist/a.handler.js, dist/b.handler.js failed',
		})
	})

	it('answers only the candidates a bundle really imports, each with the entries that reach it', async () => {
		const local = (file: string) => ({
			path: file,
		})
		const peers = await bundleEntries(
			fakeEsbuild({
				'dist/email/send-email.handler.js': {
					imports: [
						local('dist/shared.js'),
						local('node_modules/@acme/email/index.js'),
					],
				},
				'dist/shared.js': {
					imports: [
						// a cycle, as real dependencies have
						local('dist/email/send-email.handler.js'),
					],
				},
				'dist/x/translate.handler.js': {
					imports: [
						local('dist/x/text.js'),
						{
							external: true,
							path: 'node:fs',
						},
					],
				},
				'node_modules/@acme/email/index.js': {
					imports: [
						{
							external: true,
							path: 'nodemailer/lib/smtp',
						},
					],
				},
			}),
			{
				appDir: '/app',
				candidates: [
					NODEMAILER,
					MYSQL,
				],
				entryFiles: [
					'dist/email/send-email.handler.js',
					'dist/x/translate.handler.js',
				],
			},
		)
		expect(peers).toEqual([
			{
				...NODEMAILER,
				importedBy: [
					'dist/email/send-email.handler.js',
				],
			},
		])
	})
})

describe('loadEsbuild', () => {
	let app: string

	beforeEach(() => {
		app = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-esbuild-'))
	})

	afterEach(() => {
		rmSync(app, {
			force: true,
			recursive: true,
		})
	})

	it('says what to install when the workers app has no esbuild', async () => {
		await expect(loadEsbuild(app)).rejects.toThrow(
			'pnpm add -D esbuild in the workers app',
		)
	})

	it.each([
		[
			'CommonJS',
			'index.cjs',
			'module.exports = { build: () => "from the app" }',
		],
		[
			'an ES module',
			'index.mjs',
			'export const build = () => "from the app"',
		],
	])('loads the app’s own copy, as %s', async (_case, main, source) => {
		const directory = path.join(app, 'node_modules', 'esbuild')
		mkdirSync(directory, {
			recursive: true,
		})
		writeFileSync(
			path.join(directory, 'package.json'),
			JSON.stringify({
				main,
				name: 'esbuild',
			}),
		)
		writeFileSync(path.join(directory, main), source)

		expect((await loadEsbuild(app)).build({})).toBe('from the app')
	})
})

describe('singleCopyOfLibraries', () => {
	function pluginOver(resolved: {
		errors: unknown[]
		external?: boolean
		path: string
	}) {
		let callback:
			| ((args: {
					kind: string
					path: string
					pluginData?: unknown
			  }) => Promise<unknown>)
			| undefined
		const resolve = vi.fn(async () => resolved)

		singleCopyOfLibraries('/app').setup({
			onResolve(_options, registered) {
				callback = registered as never
			},
			resolve,
		})

		return {
			resolve,
			run: (args: { kind: string; path: string; pluginData?: unknown }) =>
				(callback as NonNullable<typeof callback>)(args),
		}
	}

	it('resolves every @turystack import from the workers app, so a bundle holds one copy of each library', async () => {
		const plugin = pluginOver({
			errors: [],
			path: '/app/node_modules/@turystack/nestjs-events/dist/publisher.js',
		})

		await expect(
			plugin.run({
				kind: 'import-statement',
				path: '@turystack/nestjs-events/publisher',
			}),
		).resolves.toEqual({
			external: undefined,
			path: '/app/node_modules/@turystack/nestjs-events/dist/publisher.js',
		})
		expect(plugin.resolve).toHaveBeenCalledWith(
			'@turystack/nestjs-events/publisher',
			{
				kind: 'import-statement',
				pluginData: {
					singleCopy: true,
				},
				resolveDir: '/app',
			},
		)
	})

	it('leaves to esbuild an import the app cannot resolve, and its own second pass', async () => {
		const failing = pluginOver({
			errors: [
				'not found',
			],
			path: '',
		})

		await expect(
			failing.run({
				kind: 'import-statement',
				path: '@turystack/nestjs-http',
			}),
		).resolves.toBeUndefined()
		await expect(
			failing.run({
				kind: 'import-statement',
				path: '@turystack/nestjs-events',
				pluginData: {
					singleCopy: true,
				},
			}),
		).resolves.toBeUndefined()
		expect(failing.resolve).toHaveBeenCalledTimes(1)
	})
})
