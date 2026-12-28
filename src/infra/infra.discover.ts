import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { InfraError } from '@/infra/infra.errors.js'
import { outboxRelayHandler } from '@/infra/infra.outbox.js'
import {
	type HandlerConstructor,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'

/** One compiled lambda entry and the `@Handler` it registered. */
export type DiscoveredHandler = {
	/** The `@Handler` class name — the logical id of its SST resources. */
	className: string
	/** Entry path relative to the app, POSIX separators (`dist/x.handler.js`). */
	file: string
	metadata: HandlerMetadata
}

/**
 * Which `@Handler` each entry registered, by module URL. An ES module runs
 * once per process, so a second discovery of the same entry registers
 * nothing new; the first answer is remembered instead.
 */
const registeredBy = new Map<string, HandlerConstructor[]>()

/** Compiled entries follow the `*.handler.ts` convention of the source tree. */
const ENTRY = /\.handler\.js$/

/**
 * Imports every compiled `*.handler.js` under `<appDir>/<outDir>` and pairs it
 * with the one `@Handler` class it registered.
 *
 * Compiled JavaScript, not the TypeScript source: SST bundles with esbuild,
 * which does not emit `emitDecoratorMetadata`, so a bundle of the source would
 * lose Nest's constructor injection. `tsc` output keeps it. Importing is safe
 * because `Serverless.create` boots nothing until the first invocation.
 */
export async function discoverHandlers(
	appDir: string,
	outDir = 'dist',
): Promise<DiscoveredHandler[]> {
	const root = path.join(appDir, outDir)

	const isBuilt = existsSync(root)

	if (!isBuilt) {
		throw new InfraError(
			`No ${outDir}/ in ${appDir} — build the workers app first (the CLI runs \`pnpm build\` unless --no-build)`,
		)
	}

	const files = readdirSync(root, {
		recursive: true,
	})
		.map((entry) => entry.toString())
		.filter((entry) => ENTRY.test(entry))
		.sort()

	const discovered: DiscoveredHandler[] = []
	const problems: string[] = []

	for (const entry of files) {
		const file = path.posix.join(outDir, entry.split(path.sep).join('/'))
		const url = pathToFileURL(path.join(root, entry)).href
		const before = new Set(handlerRegistry)
		const module = (await import(url)) as {
			handler?: unknown
		}
		const added =
			registeredBy.get(url) ??
			[
				...handlerRegistry,
			].filter((ctor) => !before.has(ctor))
		registeredBy.set(url, added)

		if (typeof module.handler !== 'function') {
			problems.push(
				`${file}: no \`export const handler = Serverless.create(...)\` — SST invokes that export`,
			)
		}

		if (added.length !== 1) {
			problems.push(
				`${file}: registered ${added.length} @Handler classes, expected exactly 1 per lambda entry`,
			)
			continue
		}

		discovered.push({
			className: added[0].name,
			file,
			metadata: handlerMetadataRegistry.get(added[0])!,
		})
	}

	if (problems.length > 0) {
		throw new InfraError('Handler discovery failed', problems)
	}

	if (discovered.length === 0) {
		throw new InfraError(
			`No *.handler.js under ${outDir}/ — name lambda entries *.handler.ts`,
		)
	}

	// The outbox relay is this package's own handler, deployed beside the
	// app's whenever the project has a PostgreSQL database.
	const relay = outboxRelayHandler(appDir)
	if (relay) {
		discovered.push(relay)
	}

	return discovered
}
