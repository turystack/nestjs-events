import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** The catalogue of `@turystack/nestjs-config`, as the CLI uses it. */
const CATALOG_MODULE = '@turystack/nestjs-config/env'

type EnvCatalog = {
	ENV: Record<
		string,
		{
			secret: boolean
		}
	>
	isCatalogued: (name: string) => boolean
}

/**
 * Whether an env key is a secret, by the catalogue the workers app installs:
 * its entry says so; `<AUDIENCE>_ORIGIN` and `STREAM_<TABLE>`, the catalogue's
 * patterns, are not. A key outside the catalogue is a secret — nobody said it
 * may be read in a function's configuration — and so is every key of an app
 * without the catalogue.
 */
export async function loadSecretRule(
	appDir: string,
): Promise<(key: string) => boolean> {
	const require = createRequire(path.join(appDir, 'package.json'))
	let resolved: string
	try {
		resolved = require.resolve(CATALOG_MODULE)
	} catch {
		return () => true
	}
	const { ENV, isCatalogued } = (await import(
		pathToFileURL(resolved).href
	)) as EnvCatalog
	return (key) =>
		Object.hasOwn(ENV, key) ? ENV[key].secret : !isCatalogued(key)
}
