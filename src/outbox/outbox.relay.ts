import type {
	OutboxEventRow,
	OutboxStore,
	SqlExecutor,
} from '@/outbox/outbox.store.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'

/** The env key the relay reaches the project's PostgreSQL with. */
export const OUTBOX_DATABASE_ENV = 'DATABASE_URL'

/** The relay's class name: its resources are `<stage>-<project>-obx-relay-event-outbox-…`. */
export const OUTBOX_RELAY_HANDLER = 'RelayEventOutboxHandler'

/** Why the relay runs every invocation: it claims rows, so a repeat finds none. */
export const OUTBOX_RELAY_DEDUPLICATION_OFF =
	'the relay claims each row with a lease before sending it; a repeated run finds nothing to send'

/** How often the relay runs: once a minute. */
export const OUTBOX_RELAY_SCHEDULE = 'rate(1 minute)'

/** The relay's function timeout. */
export const OUTBOX_RELAY_TIMEOUT = '1 minute'

/**
 * How long a row waits before the relay resends it. The publisher sends
 * every row right after its commit, in well under a second; a row still
 * unsent a minute later is one whose process died between the commit and
 * the send.
 */
export const OUTBOX_RESEND_AFTER_SECONDS = 60

/** How long a claimed row is the relay run's alone. */
export const OUTBOX_LEASE_SECONDS = 120

/** Rows one claim takes. */
export const OUTBOX_BATCH_SIZE = 100

/** How long a sent row is kept, for an investigation: 3 days. */
export const OUTBOX_RETENTION_SECONDS = 259_200

/** Sent rows one run deletes at most. */
export const OUTBOX_CLEANUP_LIMIT = 1000

/** The time a run leaves itself before its function's timeout. */
const RELAY_BUDGET_MILLISECONDS = 40_000

/** Sends running at once. */
const RELAY_CONCURRENCY = 10

/** What one run did. */
export type OutboxRelayResult = {
	claimed: number
	deleted: number
	failed: number
	/** Rows still waiting after the run, and the age of the oldest. */
	pending: {
		count: number
		oldestSeconds: number
		parked: number
	}
	sent: number
}

/**
 * Resends what the publisher committed and never sent, then deletes what was
 * sent long ago. A row is claimed before it is sent, so two runs never send
 * it together; a run that dies leaves its claims to expire. A row the
 * publisher sends while the relay does too — a send slower than
 * {@link OUTBOX_RESEND_AFTER_SECONDS} — reaches the bus twice, with the same
 * payload and `identifier`, and the consumer's deduplication runs it once.
 */
export async function relayOutbox(input: {
	adapter: PublisherAdapter
	executor: () => SqlExecutor
	now?: () => number
	store: OutboxStore
}): Promise<OutboxRelayResult> {
	const { adapter, store } = input
	const now = input.now ?? Date.now
	const deadline = now() + RELAY_BUDGET_MILLISECONDS
	let claimed = 0
	let sent = 0
	let failed = 0

	while (now() < deadline) {
		const rows = await store.claim(input.executor(), {
			leaseSeconds: OUTBOX_LEASE_SECONDS,
			limit: OUTBOX_BATCH_SIZE,
			olderThanSeconds: OUTBOX_RESEND_AFTER_SECONDS,
		})
		if (rows.length === 0) {
			break
		}
		claimed += rows.length
		for (let index = 0; index < rows.length; index += RELAY_CONCURRENCY) {
			// A slow bus must not push the run past its function's timeout: a
			// run cut there marks nothing, and its rows go out again on every
			// later run. What is left unsent waits for its lease to run out.
			if (now() >= deadline) {
				break
			}
			const chunk = rows.slice(index, index + RELAY_CONCURRENCY)
			const delivered: string[] = []
			const results = await Promise.allSettled(
				chunk.map((row) => send(adapter, row)),
			)
			for (const [position, result] of results.entries()) {
				const row = chunk[position]
				if (result.status === 'fulfilled') {
					delivered.push(row.outboxEventId)
					continue
				}
				failed += 1
				await store.markFailed(
					input.executor(),
					row.outboxEventId,
					String(
						(result.reason as Error | undefined)?.message ?? result.reason,
					),
				)
			}
			// Marked chunk by chunk, so what reached the bus stays sent even
			// when the run ends before the batch does.
			await store.markSent(input.executor(), delivered)
			sent += delivered.length
		}
		if (rows.length < OUTBOX_BATCH_SIZE) {
			break
		}
	}

	const deleted = await store.deleteSent(input.executor(), {
		limit: OUTBOX_CLEANUP_LIMIT,
		olderThanSeconds: OUTBOX_RETENTION_SECONDS,
	})
	const pending = await store.pending(input.executor())

	return {
		claimed,
		deleted,
		failed,
		pending,
		sent,
	}
}

function send(adapter: PublisherAdapter, row: OutboxEventRow): Promise<void> {
	return adapter.publish({
		data: undefined,
		detail: row.detail,
		name: row.name,
		source: row.source,
	})
}
