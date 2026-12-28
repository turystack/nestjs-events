import {
	bundleEntries,
	type Esbuild,
	type MissingOptionalPeer,
} from '@/infra/infra.local.bundle.js'
import { entryFileOf } from '@/infra/infra.local.js'
import type { PlannedHandler } from '@/infra/infra.plan.js'

/** The heaviest bundle `size` accepts, in megabytes, unless told otherwise. */
export const DEFAULT_BUNDLE_LIMIT_MEGABYTES = 8

/** How many of a bundle's packages the report names. */
const HEAVIEST_PACKAGES = 3

const BYTES_PER_MEGABYTE = 1_000_000

/** The domain code of `src/notifications/` — the one place an e-mail is rendered. */
const NOTIFICATIONS_DOMAIN = 'ntf'

/**
 * What renders an e-mail. In any other function it is a use-case's `send`
 * dragging the module that delivers — over a megabyte read on every cold
 * start, to publish one event.
 */
const RENDERING_PACKAGES = [
	'prettier',
	'react-dom',
	'tailwindcss',
]

/** One function's bundle, weighed. */
export type BundleSize = {
	bytes: number
	handler: PlannedHandler
	/** Bytes by package, the heaviest first; the project's own code is not one. */
	packages: {
		bytes: number
		name: string
	}[]
}

/** `…/node_modules/.pnpm/zod@4/node_modules/zod/v4/core.js` → `zod`. */
function packageOfFile(file: string): string | undefined {
	const [, inside] = /.*\/?node_modules\/(.+)$/.exec(file) ?? []
	const segments = inside?.split('/') ?? []

	return inside?.startsWith('@')
		? segments.slice(0, 2).join('/')
		: segments.at(0)
}

/** Every function's bundle, minified as the deploy does. */
export async function weighBundles(
	esbuild: Esbuild,
	input: {
		appDir: string
		candidates: MissingOptionalPeer[]
		handlers: PlannedHandler[]
	},
): Promise<BundleSize[]> {
	const handlers = new Map(
		input.handlers.map((handler) => [
			entryFileOf(handler),
			handler,
		]),
	)
	const sizes: BundleSize[] = []

	await bundleEntries(
		esbuild,
		{
			appDir: input.appDir,
			candidates: input.candidates,
			entryFiles: [
				...handlers.keys(),
			],
			minify: true,
		},
		({ entryFile, output }) => {
			const packages = new Map<string, number>()

			for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
				const name = packageOfFile(file)

				if (name) {
					packages.set(name, (packages.get(name) ?? 0) + bytesInOutput)
				}
			}
			sizes.push({
				bytes: output.bytes,
				handler: handlers.get(entryFile) as PlannedHandler,
				packages: [
					...packages,
				]
					.map(([name, bytes]) => ({
						bytes,
						name,
					}))
					.sort((a, b) => b.bytes - a.bytes),
			})
		},
	)

	return sizes.sort((a, b) => b.bytes - a.bytes)
}

const megabytes = (bytes: number) =>
	`${(bytes / BYTES_PER_MEGABYTE).toFixed(2)} MB`

/** `zod 0.32 MB, rxjs 0.12 MB`: where the weight is. */
const heaviestOf = (size: BundleSize) =>
	size.packages
		.slice(0, HEAVIEST_PACKAGES)
		.map(({ bytes, name }) => `${name} ${megabytes(bytes)}`)
		.join(', ')

/** `ord-reserve-stock  4.31 MB  (zod 0.32 MB, rxjs 0.12 MB)`. */
export function describeBundle(size: BundleSize): string {
	return `${idOf(size)}  ${megabytes(size.bytes)}  (${heaviestOf(size)})`
}

const idOf = ({ handler }: BundleSize) => `${handler.domain}-${handler.slug}`

/** What is wrong with the bundles; empty when nothing is. */
export function bundleProblems(
	sizes: BundleSize[],
	options: {
		/** `<dom>-<handler>` of the functions that do render, beside the notifications'. */
		allowRendering?: string[]
		limitMegabytes: number
	},
): string[] {
	return sizes.flatMap((size) => {
		const id = idOf(size)
		const renders =
			size.handler.domain === NOTIFICATIONS_DOMAIN ||
			options.allowRendering?.includes(id)
		const rendering = renders
			? []
			: RENDERING_PACKAGES.filter((name) =>
					size.packages.some((held) => held.name === name),
				)

		return [
			...(size.bytes > options.limitMegabytes * BYTES_PER_MEGABYTE
				? [
						`${id} is ${megabytes(size.bytes)}, over ${options.limitMegabytes} MB — ${heaviestOf(size)}`,
					]
				: []),
			...(rendering.length > 0
				? [
						`${id} bundles ${rendering.join(', ')} — it only sends: import NotificationsSenderModule instead of NotificationsModule, or name it in --allow-rendering when it does render`,
					]
				: []),
		]
	})
}
