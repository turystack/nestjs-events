import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { parseEnv } from 'node:util'

/**
 * Whether this process is a handler `sst dev` (Live) runs on the developer's
 * machine: `SST_DEV` is set. A deployed function never has it — what a
 * handler gates developer-only output on (`printInMemoryMessages` of
 * `@turystack/nestjs-notifications`).
 */
export function isLiveEnvironment(
	environment: NodeJS.ProcessEnv = process.env,
): boolean {
	return Boolean(environment.SST_DEV) && environment.SST_DEV !== 'false'
}

/**
 * `sst dev` (Live) runs a handler on the developer's machine and sets
 * `SST_DEV` in its environment (SST's "Live" page). The stack then gives the
 * function no value from SSM — a developer's stage keeps none — so the
 * handler reads the monorepo's root `.env` instead: `DATABASE_URL` on
 * `localhost`, the local Redis, the test inbox's folder store.
 *
 * Keys already set win: SST's own (`EVENT_BUS_NAME` of the developer's bus,
 * `BUCKET_NAME`, `SST_*`) are the stage's, not the file's. `AWS_*` keys are
 * never read, as the stack never hands them to a function: the file's
 * `AWS_ENDPOINT_URL` (the local emulator the API publishes to) would send
 * every SDK call of the Live function there instead of the stage.
 *
 * Returns the file read, or `undefined` when not Live or there is none.
 */
export function loadLiveEnvironment(
	environment: NodeJS.ProcessEnv = process.env,
	start: string = process.cwd(),
): string | undefined {
	if (!isLiveEnvironment(environment)) {
		return undefined
	}
	const file = rootEnvFile(start)
	if (!file) {
		return undefined
	}
	const values = parseEnv(readFileSync(file, 'utf8'))
	for (const [key, value] of Object.entries(values)) {
		if (key.startsWith('AWS_')) {
			continue
		}
		if (environment[key] === undefined && value !== undefined) {
			environment[key] = value
		}
	}
	return file
}

/** The `.env` beside the nearest `pnpm-workspace.yaml` above `start`. */
function rootEnvFile(start: string): string | undefined {
	let directory = path.resolve(start)
	while (true) {
		const isRoot = existsSync(path.join(directory, 'pnpm-workspace.yaml'))
		if (isRoot) {
			const file = path.join(directory, '.env')
			return existsSync(file) ? file : undefined
		}
		const parent = path.dirname(directory)
		if (parent === directory) {
			return undefined
		}
		directory = parent
	}
}
