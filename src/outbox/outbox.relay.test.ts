import { describe, expect, it, vi } from 'vitest'

import {
	OUTBOX_BATCH_SIZE,
	OUTBOX_CLEANUP_LIMIT,
	OUTBOX_LEASE_SECONDS,
	OUTBOX_RESEND_AFTER_SECONDS,
	OUTBOX_RETENTION_SECONDS,
	relayOutbox,
} from '@/outbox/outbox.relay.js'
import type {
	OutboxEventRow,
	OutboxStore,
	SqlExecutor,
} from '@/outbox/outbox.store.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'

const row = (id: string): OutboxEventRow => ({
	detail: `detail-${id}`,
	name: 'iam.role_created',
	outboxEventId: id,
	source: 'acme',
})

function fakeStore(batches: OutboxEventRow[][]) {
	const store = {
		claim: vi.fn(async () => batches.shift() ?? []),
		deleteSent: vi.fn(async () => 4),
		markFailed: vi.fn(async () => undefined),
		markSent: vi.fn(
			async (_executor: SqlExecutor, _ids: string[]) => undefined,
		),
		pending: vi.fn(async () => ({
			count: 1,
			oldestSeconds: 61,
		})),
	}
	return store as typeof store & OutboxStore
}

const executor = {} as SqlExecutor

describe('relayOutbox', () => {
	it('resends what it claimed byte for byte, marks the accepted sent and the refused failed', async () => {
		const store = fakeStore([
			[
				row('a'),
				row('b'),
			],
		])
		const publish = vi.fn(async (input: { detail?: string }) => {
			if (input.detail === 'detail-b') {
				throw new Error('throttled')
			}
		})
		const adapter: PublisherAdapter = {
			publish,
		}

		const result = await relayOutbox({
			adapter,
			executor: () => executor,
			store,
		})

		expect(store.claim).toHaveBeenCalledWith(executor, {
			leaseSeconds: OUTBOX_LEASE_SECONDS,
			limit: OUTBOX_BATCH_SIZE,
			olderThanSeconds: OUTBOX_RESEND_AFTER_SECONDS,
		})
		expect(publish).toHaveBeenCalledWith({
			data: undefined,
			detail: 'detail-a',
			name: 'iam.role_created',
			source: 'acme',
		})
		expect(store.markSent).toHaveBeenCalledWith(executor, [
			'a',
		])
		expect(store.markFailed).toHaveBeenCalledWith(executor, 'b', 'throttled')
		expect(store.deleteSent).toHaveBeenCalledWith(executor, {
			limit: OUTBOX_CLEANUP_LIMIT,
			olderThanSeconds: OUTBOX_RETENTION_SECONDS,
		})
		expect(result).toEqual({
			claimed: 2,
			deleted: 4,
			failed: 1,
			pending: {
				count: 1,
				oldestSeconds: 61,
			},
			sent: 1,
		})
	})

	it('claims again while batches come back full, and stops at its time budget', async () => {
		const full = Array.from(
			{
				length: OUTBOX_BATCH_SIZE,
			},
			(_, index) => row(`r${index}`),
		)
		const store = fakeStore([
			full,
			full,
			full,
		])
		let clock = 0
		const result = await relayOutbox({
			adapter: {
				// Each send takes 300 ms of the run: a full batch, 30 s.
				publish: async () => {
					clock += 300
				},
			},
			executor: () => executor,
			now: () => clock,
			store,
		})

		// The second batch is cut at the 40 s budget, after four chunks of ten.
		expect(store.claim).toHaveBeenCalledTimes(2)
		expect(result).toMatchObject({
			claimed: 2 * OUTBOX_BATCH_SIZE,
			sent: OUTBOX_BATCH_SIZE + 40,
		})
		expect(store.deleteSent).toHaveBeenCalledTimes(1)
	})

	it('marks each chunk sent as it goes, so a run cut by its budget keeps what reached the bus', async () => {
		const full = Array.from(
			{
				length: OUTBOX_BATCH_SIZE,
			},
			(_, index) => row(`r${index}`),
		)
		const store = fakeStore([
			full,
		])
		let clock = 0
		await relayOutbox({
			adapter: {
				publish: async () => {
					clock += 1_500
				},
			},
			executor: () => executor,
			now: () => clock,
			store,
		})

		// 15 s per chunk of ten: three chunks fit the 40 s budget.
		expect(store.markSent).toHaveBeenCalledTimes(3)
		expect(store.markSent.mock.calls.map(([, ids]) => ids)).toEqual([
			full.slice(0, 10).map((each) => each.outboxEventId),
			full.slice(10, 20).map((each) => each.outboxEventId),
			full.slice(20, 30).map((each) => each.outboxEventId),
		])
	})

	it('stops when nothing waits, still cleaning up', async () => {
		const store = fakeStore([])
		const result = await relayOutbox({
			adapter: {
				publish: vi.fn(),
			},
			executor: () => executor,
			store,
		})
		expect(result).toMatchObject({
			claimed: 0,
			failed: 0,
			sent: 0,
		})
		expect(store.markSent).not.toHaveBeenCalled()
		expect(store.deleteSent).toHaveBeenCalledTimes(1)
	})
})
