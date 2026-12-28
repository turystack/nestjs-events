import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

const SOURCE = path.resolve(__dirname, '..')
const DIST = path.resolve(__dirname, '../../dist')

/** Every specifier a module names: static imports, re-exports and `import()`. */
function specifiersOf(code: string): string[] {
	const found = new Set<string>()
	const patterns = [
		/^\s*import\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm,
		/^\s*import\s+['"]([^'"]+)['"]/gm,
		/^\s*export\s+(?!type\b)[^'"]*?from\s+['"]([^'"]+)['"]/gm,
		/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
	]
	for (const pattern of patterns) {
		for (const match of code.matchAll(pattern)) {
			found.add(match[1])
		}
	}
	return [
		...found,
	]
}

/**
 * The packages `entry`'s import graph reaches, following this package's own
 * modules: `@/` and relative ones, `.js` mapped to `.ts` in the source tree.
 */
function packagesReachedFrom(entry: string, root: string, source: boolean) {
	const seen = new Set<string>()
	const packages = new Set<string>()
	const queue = [
		entry,
	]
	while (queue.length > 0) {
		const file = queue.pop() as string
		if (seen.has(file)) {
			continue
		}
		seen.add(file)
		for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
			const local = specifier.startsWith('@/')
				? path.join(root, specifier.slice(2))
				: specifier.startsWith('.')
					? path.resolve(path.dirname(file), specifier)
					: undefined
			if (local === undefined) {
				packages.add(specifier)
				continue
			}
			queue.push(source ? local.replace(/\.js$/, '.ts') : local)
		}
	}
	return [
		...packages,
	].sort()
}

/** What a browser bundle may reach through `./local`: Node built-ins and superjson-free helpers. */
const forbidden = (name: string) =>
	name.startsWith('@nestjs/') ||
	name.startsWith('@turystack/') ||
	name.startsWith('@aws-sdk/') ||
	name === 'drizzle-orm' ||
	name === 'reflect-metadata'

describe('the ./local entry stays free of the runtime', () => {
	it('reaches no Nest, Turystack runtime library or AWS SDK from the source', () => {
		const reached = packagesReachedFrom(
			path.join(SOURCE, 'infra/infra.local.guard.ts'),
			SOURCE,
			true,
		)

		expect(reached.filter(forbidden)).toEqual([])
		expect(reached.length).toBeGreaterThan(0)
	})

	it.runIf(existsSync(path.join(DIST, 'infra/infra.local.guard.js')))(
		'reaches none of them from the built dist either',
		() => {
			const reached = packagesReachedFrom(
				path.join(DIST, 'infra/infra.local.guard.js'),
				DIST,
				false,
			)

			expect(reached.filter(forbidden)).toEqual([])
		},
	)
})
