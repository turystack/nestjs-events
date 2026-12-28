import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { InfraError } from '@/infra/infra.errors.js'

/** Where `@turystack/nestjs-config` answers what `defineConfigSchema` recorded. */
const SCHEMA_MODULE = '@turystack/nestjs-config/architecture'

/** One environment variable the workers' config schema declares, by name. */
export type DeclaredVariable = {
	name: string
	/** The schema accepts it unset, or has a default: the functions boot without it. */
	optional: boolean
}

type SchemaModule = {
	describeArchitecture: () => {
		items: {
			id: string
			optional: boolean
		}[]
	}[]
}

/**
 * The variables the workers read: the names of the config schema their
 * handlers import (`defineConfigSchema`), never a value. The schema is
 * compiled with the app, so a checkout that has no `.env` — the pipeline's —
 * answers the same as the developer's machine. Call it after
 * `discoverHandlers`: importing the handlers is what records the schema.
 */
export async function declaredVariables(
	appDir: string,
): Promise<DeclaredVariable[]> {
	const require = createRequire(path.join(appDir, 'package.json'))
	let resolved: string
	try {
		resolved = require.resolve(SCHEMA_MODULE)
	} catch {
		throw new InfraError(
			'@turystack/nestjs-config is not installed in the workers app — its defineConfigSchema names the variables the functions read',
		)
	}
	const { describeArchitecture } = (await import(
		pathToFileURL(resolved).href
	)) as SchemaModule
	const variables = describeArchitecture().flatMap(({ items }) =>
		items.map(({ id, optional }) => ({
			name: id,
			optional,
		})),
	)
	if (variables.length === 0) {
		throw new InfraError(
			'No config schema in the workers app — declare the variables the functions read with defineConfigSchema of @turystack/nestjs-config, in the module every handler imports',
		)
	}
	return variables
}
