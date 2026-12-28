import {
	SECRETS_NAMES_ENV,
	SECRETS_PREFIX_ENV,
} from '@/workers/workers.secrets.constants.js'

/** Reads parameters by full name; the ones that do not exist are left out. */
type ReadParameters = (names: readonly string[]) => Promise<Map<string, string>>

/**
 * Fills the environment with the function's secrets, read from SSM on its
 * cold start. Lambda's environment holds 4 KB and shows its values to anyone
 * who reads the function's configuration, so the stack gives the function
 * only where they are ({@link SECRETS_PREFIX_ENV}, {@link SECRETS_NAMES_ENV}).
 *
 * A key already set is not read again: one read per process, and nothing in
 * a process the stack gave no names to (`sst dev`, a test).
 *
 * @throws {Error} naming the parameters that do not exist, never a value.
 */
export async function loadSecretEnvironment(
	environment: NodeJS.ProcessEnv = process.env,
	read: ReadParameters = async (names) => {
		const { readParameters } = await import('@/workers/aws/aws.parameters.js')
		return readParameters(names)
	},
): Promise<void> {
	const keys = (environment[SECRETS_NAMES_ENV] ?? '')
		.split(',')
		.filter((key) => key !== '' && environment[key] === undefined)
	if (keys.length === 0) {
		return
	}
	const nameOf = (key: string) => `${environment[SECRETS_PREFIX_ENV]}/${key}`
	const values = await read(keys.map(nameOf))
	const missing = keys.map(nameOf).filter((name) => !values.has(name))
	if (missing.length > 0) {
		throw new Error(
			`[events] ${missing.length} secret(s) missing in SSM: ${missing.join(', ')}`,
		)
	}
	for (const key of keys) {
		environment[key] = values.get(nameOf(key))
	}
}
