import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'

import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import {
	OUTBOX_DATABASE_ENV,
	OUTBOX_RELAY_DEDUPLICATION_OFF,
	OUTBOX_RELAY_HANDLER,
	OUTBOX_RELAY_SCHEDULE,
	OUTBOX_RELAY_TIMEOUT,
} from '@/outbox/outbox.relay.js'

/**
 * What a workers app resolves when its project has a PostgreSQL database:
 * the database library and the driver it connects with.
 */
export const OUTBOX_DATABASE_PACKAGES = [
	'@turystack/nestjs-database',
	'pg',
] as const

/**
 * Refuses a plan that leaves the outbox without its relay: the workers'
 * config schema or the root `.env` names `DATABASE_URL`, so an app of the project (the API) writes
 * `outbox_event` rows, but the workers app cannot deploy the relay that
 * resends them — a crash after a commit would lose that event for good.
 */
export function outboxRelayProblem(
	handlers: readonly DiscoveredHandler[],
	envKeys: readonly string[],
): string | undefined {
	const hasDatabase = envKeys.includes(OUTBOX_DATABASE_ENV)
	const hasRelay = handlers.some(
		(handler) => handler.className === OUTBOX_RELAY_HANDLER,
	)
	if (!hasDatabase || hasRelay) {
		return undefined
	}
	return `the project has a database (DATABASE_URL) whose apps write the event outbox, but the workers app cannot deploy its relay — add ${OUTBOX_DATABASE_PACKAGES.join(' and ')} to the workers app`
}

/** The relay's compiled entry, inside this package. */
export const OUTBOX_RELAY_ENTRY =
	'dist/event-outbox/relay-event-outbox.handler.js'

/**
 * The outbox relay as a handler of the plan, when the project has a
 * PostgreSQL database — its workers app resolves `@turystack/nestjs-database`
 * and `pg`: the publisher writes an outbox there, and the relay is what
 * resends it, reading the database from `DATABASE_URL` like every function.
 * The entry is this package's own compiled file, addressed from the app
 * through its `node_modules` link — the project writes nothing. `undefined`
 * when the project has no such database.
 */
export function outboxRelayHandler(
	appDir: string,
): DiscoveredHandler | undefined {
	const require = createRequire(path.join(appDir, 'package.json'))
	for (const name of OUTBOX_DATABASE_PACKAGES) {
		try {
			require.resolve(name)
		} catch {
			return undefined
		}
	}
	const linked = path.join(
		'node_modules',
		'@turystack',
		'nestjs-events',
		OUTBOX_RELAY_ENTRY,
	)
	const file = existsSync(path.join(appDir, linked))
		? linked
		: path.relative(
				appDir,
				path.join(
					path.dirname(
						require.resolve('@turystack/nestjs-events/package.json'),
					),
					OUTBOX_RELAY_ENTRY,
				),
			)
	return {
		className: OUTBOX_RELAY_HANDLER,
		file: file.split(path.sep).join('/'),
		metadata: {
			deduplication: {
				disabled: OUTBOX_RELAY_DEDUPLICATION_OFF,
			},
			infra: {
				function: {
					timeout: OUTBOX_RELAY_TIMEOUT,
				},
				trigger: {
					schedule: OUTBOX_RELAY_SCHEDULE,
				},
			},
			source: 'schedule',
		},
	}
}
