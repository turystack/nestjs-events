import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateRawSync } from 'node:zlib'

import { InfraError } from '@/infra/infra.errors.js'
import { NEST_OPTIONAL_EXTERNALS } from '@/infra/infra.render.js'

/**
 * What the deploy's bundler (SST's esbuild) gets for every function, so a
 * local bundle is the deployed one: ESM for Node 24, `module` before `main`,
 * and the banner SST prepends so CommonJS dependencies find `require`,
 * `__filename` and `__dirname` inside an ES module.
 */
export const BUNDLE_BANNER =
	"import { createRequire as topLevelCreateRequire } from 'module';const require = topLevelCreateRequire(import.meta.url);import { fileURLToPath as topLevelFileUrlToPath } from 'url';import { dirname as topLevelDirname } from 'path';const __filename = topLevelFileUrlToPath(import.meta.url);const __dirname = topLevelDirname(__filename);"

type PackageJson = {
	name?: string
	dependencies?: Record<string, string>
	optionalDependencies?: Record<string, string>
	peerDependencies?: Record<string, string>
	peerDependenciesMeta?: Record<
		string,
		{
			optional?: boolean
		}
	>
}

/** One optional peer nothing installed, and the packages that declare it. */
export type MissingOptionalPeer = {
	name: string
	declaredBy: string[]
}

/** The directory holding `<dependency>/package.json` as Node would find it from `from`. */
function packageDirOf(dependency: string, from: string): string | undefined {
	let directory = from
	while (true) {
		const isNodeModules = path.basename(directory) === 'node_modules'
		if (!isNodeModules) {
			const candidate = path.join(directory, 'node_modules', dependency)
			if (existsSync(path.join(candidate, 'package.json'))) {
				return realpathSync(candidate)
			}
		}
		const parent = path.dirname(directory)
		if (parent === directory) {
			return undefined
		}
		directory = parent
	}
}

function readPackage(directory: string): PackageJson {
	try {
		return JSON.parse(
			readFileSync(path.join(directory, 'package.json'), 'utf8'),
		) as PackageJson
	} catch {
		return {}
	}
}

/**
 * The optional peers (`peerDependenciesMeta.<name>.optional`) of the app's
 * runtime dependency tree that no declaring package can resolve — e.g.
 * `@turystack/nestjs-notifications`' `nodemailer`, the SMTP transport's package,
 * where the app sends with SES. esbuild fails a bundle on an import it
 * cannot resolve, even one only reached at runtime when the feature is
 * configured, so these are bundled as externals: the lib that imports one
 * reports it missing if it is ever used.
 *
 * A peer resolvable from any declaring package (the three AI SDKs, installed
 * in the app) is never external: marking it would drop it from the bundle
 * everywhere.
 */
export function missingOptionalPeers(appDir: string): MissingOptionalPeer[] {
	const root = realpathSync(appDir)
	const seen = new Set<string>()
	const queue: string[] = [
		root,
	]
	const declared = new Map<
		string,
		{
			by: Set<string>
			resolvable: boolean
		}
	>()

	while (queue.length > 0) {
		const directory = queue.shift() as string
		if (seen.has(directory)) {
			continue
		}
		seen.add(directory)
		const manifest = readPackage(directory)
		const label = manifest.name ?? path.basename(directory)
		for (const [peer, meta] of Object.entries(
			manifest.peerDependenciesMeta ?? {},
		)) {
			if (!meta?.optional) {
				continue
			}
			const entry = declared.get(peer) ?? {
				by: new Set<string>(),
				resolvable: false,
			}
			entry.by.add(label)
			const found = packageDirOf(peer, directory)
			if (found) {
				entry.resolvable = true
			}
			declared.set(peer, entry)
		}
		// what ships: dependencies, never devDependencies; peers are the
		// app's own dependencies, reached from it
		const runtime = {
			...manifest.dependencies,
			...manifest.optionalDependencies,
		}
		for (const dependency of Object.keys(runtime)) {
			const found = packageDirOf(dependency, directory)
			if (found && !seen.has(found)) {
				queue.push(found)
			}
		}
	}

	const appResolves = (peer: string) => packageDirOf(peer, root) !== undefined

	return [
		...declared,
	]
		.filter(([peer, entry]) => !entry.resolvable && !appResolves(peer))
		.filter(([peer]) => !NEST_OPTIONAL_EXTERNALS.includes(peer))
		.map(([peer, entry]) => ({
			declaredBy: [
				...entry.by,
			].sort(),
			name: peer,
		}))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
}

/** An optional peer nothing installed, and the entries whose bundle imports it. */
export type ImportedOptionalPeer = MissingOptionalPeer & {
	importedBy: string[]
}

/** One file of a bundle, as esbuild's metafile weighs it. */
export type BundleOutput = {
	bytes: number
	/** The input the file was bundled from, when it is an entry's. */
	entryPoint?: string
	inputs: Record<
		string,
		{
			bytesInOutput: number
		}
	>
}

/** Every file a build read, with what it imports: another input, or an external. */
type BundleInputs = Record<
	string,
	{
		imports: {
			external?: boolean
			path: string
		}[]
	}
>

/** The part of esbuild the bundles need. */
export type Esbuild = {
	build(options: Record<string, unknown>): Promise<{
		errors: unknown[]
		metafile?: {
			inputs: BundleInputs
			outputs?: Record<string, BundleOutput>
		}
		outputFiles?: {
			contents: Uint8Array
			path: string
		}[]
		warnings: unknown[]
	}>
}

/** `nodemailer` and `nodemailer/lib/x` are both imports of the package `nodemailer`. */
function packageOf(specifier: string) {
	const parts = specifier.split('/')
	return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

/** One function's bundle: the compiled entry, every dependency inlined but the externals. */
export type EntryBundle = {
	contents: Uint8Array
	entryFile: string
	output: BundleOutput
}

/**
 * How many entries one esbuild call bundles. The entries of a call share one
 * reading of the dependency tree, which is most of the time a bundle takes;
 * each still holds its whole link in memory — about 280 MB for a function of a
 * real app, 2.3 GB for eight and 5 GB for twenty-five, which was hardly faster.
 */
export const BUNDLE_BATCH_SIZE = 8

type BundleInput = {
	appDir: string
	/** The missing optional peers, all kept external: one no entry imports changes no bundle. */
	candidates: MissingOptionalPeer[]
	entryFiles: string[]
	/** Minified as the deploy ships it. */
	minify?: boolean
}

/**
 * Bundles every entry as the deploy does, {@link BUNDLE_BATCH_SIZE} at a time,
 * and hands each bundle to `onBundle` as its batch ends, so that nothing holds
 * them all. Resolves to the candidates the bundles really import — the ones
 * without which esbuild fails — each with the entries that import it.
 */
export async function bundleEntries(
	esbuild: Esbuild,
	input: BundleInput,
	onBundle?: (bundle: EntryBundle) => void,
): Promise<ImportedOptionalPeer[]> {
	const importers = new Map(
		input.candidates.map((candidate) => [
			candidate.name,
			new Set<string>(),
		]),
	)

	for (
		let start = 0;
		start < input.entryFiles.length;
		start += BUNDLE_BATCH_SIZE
	) {
		const entryFiles = input.entryFiles.slice(start, start + BUNDLE_BATCH_SIZE)
		const result = await buildBatch(esbuild, {
			...input,
			entryFiles,
		})
		const inputs = result.metafile?.inputs ?? {}
		const outputs = new Map(
			Object.entries(result.metafile?.outputs ?? {}).map(([file, output]) => [
				path.basename(file),
				output,
			]),
		)
		const contents = new Map(
			result.outputFiles?.map((file) => [
				path.basename(file.path),
				file.contents,
			]),
		)

		for (const [index, entryFile] of entryFiles.entries()) {
			const fileName = `${index}.js`
			const output = outputs.get(fileName)
			const bundle = contents.get(fileName)

			if (!output?.entryPoint || !bundle) {
				throw new InfraError(`Bundling ${entryFile} produced no output`)
			}
			for (const name of externalPackagesOf(inputs, output.entryPoint)) {
				importers.get(name)?.add(entryFile)
			}
			onBundle?.({
				contents: bundle,
				entryFile,
				output,
			})
		}
	}

	return input.candidates.flatMap((candidate) => {
		const importedBy = [
			...(importers.get(candidate.name) ?? []),
		].sort()

		return importedBy.length > 0
			? [
					{
						...candidate,
						importedBy,
					},
				]
			: []
	})
}

/**
 * The external packages one entry reaches. The metafile's inputs are those of
 * the whole batch, so they are followed from the entry.
 */
function externalPackagesOf(inputs: BundleInputs, entryPoint: string) {
	const packages = new Set<string>()
	const reached = new Set([
		entryPoint,
	])

	// a Set visits what is added to it while it is walked
	for (const file of reached) {
		for (const item of inputs[file]?.imports ?? []) {
			if (item.external) {
				packages.add(packageOf(item.path))
			} else {
				reached.add(item.path)
			}
		}
	}

	return packages
}

/** esbuild from the workers app, which installs it (a devDependency) to run `local`. */
export async function loadEsbuild(appDir: string): Promise<Esbuild> {
	const require = createRequire(path.join(appDir, 'package.json'))
	let resolved: string
	try {
		resolved = require.resolve('esbuild')
	} catch {
		throw new InfraError(
			'bundles are built with esbuild, as the deploy does — pnpm add -D esbuild in the workers app',
		)
	}
	const module = (await import(pathToFileURL(resolved).href)) as Esbuild & {
		default?: Esbuild
	}
	return module.default ?? module
}

/** The libraries a bundle holds exactly one copy of: `@turystack/*`. */
const SINGLE_COPY = /^@turystack\//

/**
 * Every `@turystack/*` import resolved from the workers app, whoever imports
 * it. pnpm installs one copy of a library per set of peers, so a domain's
 * package and the app can link two copies of `@turystack/nestjs-events`; a
 * bundle holding both has two `PublisherService` classes, and a use-case of
 * the domain asks Nest for the one no module provides. An import the app
 * cannot resolve keeps its own resolution.
 */
export function singleCopyOfLibraries(appDir: string) {
	return {
		name: 'turystack-single-copy',
		setup(builder: {
			onResolve(
				options: {
					filter: RegExp
				},
				callback: (args: {
					kind: string
					path: string
					pluginData?: unknown
				}) => Promise<
					| {
							external?: boolean
							path: string
					  }
					| undefined
				>,
			): void
			resolve(
				path: string,
				options: {
					kind: string
					pluginData: unknown
					resolveDir: string
				},
			): Promise<{
				errors: unknown[]
				external?: boolean
				path: string
			}>
		}) {
			builder.onResolve(
				{
					filter: SINGLE_COPY,
				},
				async (args) => {
					const again = (
						args.pluginData as
							| {
									singleCopy?: boolean
							  }
							| undefined
					)?.singleCopy

					if (again) {
						return undefined
					}

					const fromApp = await builder.resolve(args.path, {
						kind: args.kind,
						pluginData: {
							singleCopy: true,
						},
						resolveDir: appDir,
					})

					if (fromApp.errors.length > 0) {
						return undefined
					}

					return {
						external: fromApp.external,
						path: fromApp.path,
					}
				},
			)
		},
	}
}

/**
 * One esbuild call for the batch. esbuild says which file has the error, not
 * which entry reached it, so a batch that fails is built again entry by entry
 * and the first one that fails alone is the one named.
 */
async function buildBatch(esbuild: Esbuild, input: BundleInput) {
	try {
		return await build(esbuild, input)
	} catch (error) {
		if (input.entryFiles.length > 1) {
			for (const entryFile of input.entryFiles) {
				await buildBatch(esbuild, {
					...input,
					entryFiles: [
						entryFile,
					],
				})
			}
		}
		const errors = (
			error as {
				errors?: {
					text: string
				}[]
			}
		).errors
		throw new InfraError(
			`Bundling ${input.entryFiles.join(', ')} failed`,
			errors?.map((item) => item.text) ?? [
				(error as Error).message,
			],
		)
	}
}

function build(esbuild: Esbuild, input: BundleInput) {
	return esbuild.build({
		absWorkingDir: input.appDir,
		banner: {
			js: BUNDLE_BANNER,
		},
		bundle: true,
		// named by position: two entries may share a file name
		entryPoints: Object.fromEntries(
			input.entryFiles.map((entryFile, index) => [
				String(index),
				path.join(input.appDir, entryFile),
			]),
		),
		external: [
			...NEST_OPTIONAL_EXTERNALS,
			...input.candidates.map((candidate) => candidate.name),
		],
		format: 'esm',
		// Nest finds a provider by its class; the logs name it.
		keepNames: input.minify ?? false,
		logLevel: 'silent',
		mainFields: [
			'module',
			'main',
		],
		metafile: true,
		minify: input.minify ?? false,
		outdir: 'bundles',
		platform: 'node',
		plugins: [
			singleCopyOfLibraries(input.appDir),
		],
		sourcemap: false,
		target: 'node24',
		write: false,
	})
}

const CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let index = 0; index < 256; index += 1) {
		let value = index
		for (let bit = 0; bit < 8; bit += 1) {
			value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
		}
		table[index] = value >>> 0
	}
	return table
})()

function crc32(data: Uint8Array) {
	let crc = 0xffffffff
	for (const byte of data) {
		crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
	}
	return (crc ^ 0xffffffff) >>> 0
}

/** 1980-01-01 00:00, the zip epoch: a fixed date keeps the zip, and its CodeSha256, stable. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1
const DOS_TIME = 0

/**
 * A zip holding one file, deflated, byte-identical for the same content —
 * so an unchanged bundle leaves the function's `CodeSha256` unchanged.
 */
export function zipOneFile(name: string, content: Uint8Array): Uint8Array {
	const fileName = Buffer.from(name, 'utf8')
	const compressed = deflateRawSync(content)
	const crc = crc32(content)

	const local = Buffer.alloc(30)
	local.writeUInt32LE(0x04034b50, 0)
	local.writeUInt16LE(20, 4)
	local.writeUInt16LE(0, 6)
	local.writeUInt16LE(8, 8)
	local.writeUInt16LE(DOS_TIME, 10)
	local.writeUInt16LE(DOS_DATE, 12)
	local.writeUInt32LE(crc, 14)
	local.writeUInt32LE(compressed.length, 18)
	local.writeUInt32LE(content.byteLength, 22)
	local.writeUInt16LE(fileName.length, 26)
	local.writeUInt16LE(0, 28)

	const central = Buffer.alloc(46)
	central.writeUInt32LE(0x02014b50, 0)
	// made by Unix, version 2.0: the external attributes below are Unix modes
	central.writeUInt16LE((3 << 8) | 20, 4)
	central.writeUInt16LE(20, 6)
	central.writeUInt16LE(0, 8)
	central.writeUInt16LE(8, 10)
	central.writeUInt16LE(DOS_TIME, 12)
	central.writeUInt16LE(DOS_DATE, 14)
	central.writeUInt32LE(crc, 16)
	central.writeUInt32LE(compressed.length, 20)
	central.writeUInt32LE(content.byteLength, 24)
	central.writeUInt16LE(fileName.length, 28)
	central.writeUInt16LE(0, 30)
	central.writeUInt16LE(0, 32)
	central.writeUInt16LE(0, 34)
	central.writeUInt16LE(0, 36)
	// -rw-r--r--: the runtime user must be able to read the bundle
	central.writeUInt32LE((0o100644 << 16) >>> 0, 38)
	central.writeUInt32LE(0, 42)

	const centralOffset = local.length + fileName.length + compressed.length
	const centralSize = central.length + fileName.length
	const end = Buffer.alloc(22)
	end.writeUInt32LE(0x06054b50, 0)
	end.writeUInt16LE(0, 4)
	end.writeUInt16LE(0, 6)
	end.writeUInt16LE(1, 8)
	end.writeUInt16LE(1, 10)
	end.writeUInt32LE(centralSize, 12)
	end.writeUInt32LE(centralOffset, 16)
	end.writeUInt16LE(0, 20)

	return new Uint8Array(
		Buffer.concat([
			local,
			fileName,
			compressed,
			central,
			fileName,
			end,
		]),
	)
}
