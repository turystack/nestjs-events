import { generateId } from '@turystack/fields/id'

import { OUTBOX_EVENT_ID_PREFIX } from '@/outbox/outbox.schema.js'

/** Rows one insert statement writes. */
export const OUTBOX_INSERT_CHUNK = 1000

/**
 * Relay attempts after which a row is parked: no longer claimed, kept with
 * its `last_error` for a person to look at (`pending` counts it).
 */
export const OUTBOX_MAX_ATTEMPTS = 10

/** drizzle's `sql` tag, as far as the store uses it. */
export type SqlTag = (
	strings: TemplateStringsArray,
	...values: unknown[]
) => unknown

/** A client that runs one statement: the drizzle client or a transaction of it. */
export type SqlExecutor = {
	execute(query: unknown): Promise<{
		rows: Record<string, unknown>[]
	}>
}

/** One event as the publisher writes it. */
export type OutboxEventInput = {
	detail: string
	identifier?: string
	name: string
	source: string
}

/** One row the store hands back to be sent. */
export type OutboxEventRow = OutboxEventInput & {
	attempts?: number
	outboxEventId: string
}

/** The `identifier` of a payload (`EVT-7`), as the outbox keys a fact by. */
export function outboxIdentifierOf(data: unknown): string | undefined {
	if (!data || typeof data !== 'object') {
		return undefined
	}
	const identifier = (
		data as {
			identifier?: unknown
		}
	).identifier
	if (typeof identifier === 'string' && identifier.length > 0) {
		return identifier
	}
	if (typeof identifier === 'number' && Number.isFinite(identifier)) {
		return String(identifier)
	}
	return undefined
}

/**
 * The outbox's statements over `outbox_event`, raw SQL on whichever
 * executor the caller hands in: the transaction in flight for the insert,
 * the pool for everything after the commit. Every instant is the
 * database's own clock (`clock_timestamp()`), never this process's.
 */
export class OutboxStore {
	constructor(private readonly sql: SqlTag) {}

	/**
	 * Writes the events of one transaction, on it. A fact already in the
	 * outbox — the same `name` and `identifier`, a retried operation that
	 * published it again — is not written twice; the ids of the rows this
	 * call did write come back, and only those are sent.
	 */
	async insert(
		executor: SqlExecutor,
		events: OutboxEventInput[],
		isTest: boolean,
	): Promise<OutboxEventRow[]> {
		// The last publish of a fact in one transaction wins: it carries the
		// state the transaction ends with. An event with no identifier is a
		// fact of its own: a fresh symbol never collides.
		const unique = new Map<string | symbol, OutboxEventInput>()
		for (const event of events) {
			const fact =
				event.identifier === undefined
					? Symbol(event.name)
					: `${event.name}\u0000${event.identifier}`
			unique.delete(fact)
			unique.set(fact, event)
		}
		const rows = [
			...unique.values(),
		].map((event) => ({
			...event,
			// The table's own prefixed id (`obx`, reserved for it): this raw
			// insert does not go through a repository, so it generates it.
			outboxEventId: generateId(OUTBOX_EVENT_ID_PREFIX),
		}))
		if (rows.length === 0) {
			return []
		}
		const { sql } = this
		const written = new Set<string>()
		// Chunked: one statement binds at most 65 535 parameters, 6 per row.
		for (let index = 0; index < rows.length; index += OUTBOX_INSERT_CHUNK) {
			const values = rows
				.slice(index, index + OUTBOX_INSERT_CHUNK)
				.map(
					(row) =>
						sql`(${row.outboxEventId}, ${row.name}, ${row.identifier ?? null}, ${row.source}, ${row.detail}, clock_timestamp(), ${isTest})`,
				)
			const result = await executor.execute(
				sql`insert into outbox_event (outbox_event_id, name, identifier, source, detail, created_at, is_test) values ${this.join(values)} on conflict (name, identifier) do nothing returning outbox_event_id`,
			)
			for (const row of result.rows) {
				written.add(String(row.outbox_event_id))
			}
		}
		return rows.filter((row) => written.has(row.outboxEventId))
	}

	/** Marks the rows the bus accepted as sent; a row already sent stays as it was. */
	async markSent(executor: SqlExecutor, ids: string[]): Promise<void> {
		if (ids.length === 0) {
			return
		}
		await executor.execute(
			this
				.sql`update outbox_event set sent_at = clock_timestamp(), claimed_until = null, last_error = null where outbox_event_id in ${ids} and sent_at is null`,
		)
	}

	/** Records why a resend failed; the row waits for its lease to run out. */
	async markFailed(
		executor: SqlExecutor,
		id: string,
		error: string,
	): Promise<void> {
		await executor.execute(
			this
				.sql`update outbox_event set last_error = left(${error}, 1000) where outbox_event_id = ${id} and sent_at is null`,
		)
	}

	/**
	 * Claims up to `limit` rows that were not sent `olderThanSeconds` after
	 * they were written, oldest first, for `leaseSeconds`: one statement,
	 * `FOR UPDATE SKIP LOCKED` inside, so two relays never claim one row and
	 * neither waits on the other; the lease keeps the row from the next run
	 * while this one sends it.
	 */
	async claim(
		executor: SqlExecutor,
		options: {
			leaseSeconds: number
			limit: number
			olderThanSeconds: number
		},
	): Promise<OutboxEventRow[]> {
		const result = await executor.execute(
			this
				.sql`update outbox_event set claimed_until = clock_timestamp() + make_interval(secs => ${options.leaseSeconds}), attempts = attempts + 1 where outbox_event_id in (select outbox_event_id from outbox_event where sent_at is null and created_at < clock_timestamp() - make_interval(secs => ${options.olderThanSeconds}) and attempts < ${OUTBOX_MAX_ATTEMPTS} and (claimed_until is null or claimed_until < clock_timestamp()) order by created_at limit ${options.limit} for update skip locked) returning outbox_event_id, name, identifier, source, detail, attempts`,
		)
		return result.rows.map((row) => ({
			attempts: Number(row.attempts),
			detail: String(row.detail),
			...(row.identifier !== null &&
				row.identifier !== undefined && {
					identifier: String(row.identifier),
				}),
			name: String(row.name),
			outboxEventId: String(row.outbox_event_id),
			source: String(row.source),
		}))
	}

	/** Deletes up to `limit` rows sent more than `olderThanSeconds` ago; how many. */
	async deleteSent(
		executor: SqlExecutor,
		options: {
			limit: number
			olderThanSeconds: number
		},
	): Promise<number> {
		const result = await executor.execute(
			this
				.sql`delete from outbox_event where outbox_event_id in (select outbox_event_id from outbox_event where sent_at < clock_timestamp() - make_interval(secs => ${options.olderThanSeconds}) order by sent_at limit ${options.limit} for update skip locked) returning outbox_event_id`,
		)
		return result.rows.length
	}

	/**
	 * How many rows wait, the age in seconds of the oldest, and how many are
	 * parked — out of attempts, never resent on their own.
	 */
	async pending(executor: SqlExecutor): Promise<{
		count: number
		oldestSeconds: number
		parked: number
	}> {
		const result = await executor.execute(
			this
				.sql`select count(*)::int as count, coalesce(extract(epoch from clock_timestamp() - min(created_at)), 0)::int as oldest, count(*) filter (where attempts >= ${OUTBOX_MAX_ATTEMPTS})::int as parked from outbox_event where sent_at is null`,
		)
		const [row] = result.rows
		return {
			count: Number(row?.count ?? 0),
			oldestSeconds: Number(row?.oldest ?? 0),
			parked: Number(row?.parked ?? 0),
		}
	}

	private join(parts: unknown[]): unknown {
		const { sql } = this
		return parts.reduce((joined, part) => sql`${joined}, ${part}`)
	}
}
