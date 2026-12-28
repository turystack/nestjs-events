import { describe, expect, it } from 'vitest'

import {
	OUTBOX_INSERT_CHUNK,
	OUTBOX_MAX_ATTEMPTS,
	OutboxStore,
	outboxIdentifierOf,
	type SqlExecutor,
	type SqlTag,
} from '@/outbox/outbox.store.js'

type Statement = {
	text: string
	values: unknown[]
}

/** drizzle's `sql` as text: a nested statement is inlined, a value is `$n`. */
function fakeSql(): SqlTag {
	const tag = (strings: TemplateStringsArray, ...values: unknown[]) => {
		const statement: Statement = {
			text: '',
			values: [],
		}
		strings.forEach((part, index) => {
			statement.text += part
			if (index >= values.length) {
				return
			}
			const value = values[index]
			if (
				value &&
				typeof value === 'object' &&
				'text' in value &&
				'values' in value
			) {
				const nested = value as Statement
				statement.text += nested.text
				statement.values.push(...nested.values)
				return
			}
			statement.values.push(value)
			statement.text += `$${statement.values.length}`
		})
		return statement
	}
	return tag as SqlTag
}

function fakeExecutor(answer: (statement: Statement) => unknown[] = () => []) {
	const statements: Statement[] = []
	const executor: SqlExecutor = {
		async execute(query) {
			const statement = query as Statement
			statements.push(statement)
			return {
				rows: answer(statement) as Record<string, unknown>[],
			}
		},
	}
	return {
		executor,
		statements,
	}
}

const event = (name: string, identifier?: string) => ({
	detail: `{"name":"${name}"}`,
	...(identifier !== undefined && {
		identifier,
	}),
	name,
	source: 'acme',
})

describe('outboxIdentifierOf', () => {
	it('reads the identifier the use-case derived, never makes one', () => {
		expect(
			outboxIdentifierOf({
				identifier: 'role-1:2026-12-06T10:00:00.000Z',
			}),
		).toBe('role-1:2026-12-06T10:00:00.000Z')
		expect(
			outboxIdentifierOf({
				identifier: 42,
			}),
		).toBe('42')
		expect(
			outboxIdentifierOf({
				identifier: '',
			}),
		).toBeUndefined()
		expect(outboxIdentifierOf(null)).toBeUndefined()
		expect(outboxIdentifierOf('x')).toBeUndefined()
	})
})

describe('OutboxStore.insert', () => {
	it('writes each fact once, on the executor it is given, and returns only what it wrote', async () => {
		const store = new OutboxStore(fakeSql())
		let written: string[] = []
		const { executor, statements } = fakeExecutor((statement) => {
			const ids = statement.values.filter(
				(value, index) => index % 6 === 0 && typeof value === 'string',
			) as string[]
			// the database already holds the second fact
			written = ids.filter((_, index) => index !== 1)
			return written.map((id) => ({
				outbox_event_id: id,
			}))
		})

		const rows = await store.insert(
			executor,
			[
				event('iam.role_created', 'role-1'),
				event('iam.role_updated', 'role-1:t1'),
				event('iam.role_created', 'role-1'),
				event('iam.role_deleted'),
				event('iam.role_deleted'),
			],
			true,
		)

		expect(statements).toHaveLength(1)
		expect(statements[0].text).toMatch(
			/^insert into outbox_event \(outbox_event_id, name, identifier, source, detail, created_at, is_test\) values \(\$1, \$2, \$3, \$4, \$5, clock_timestamp\(\), \$6\), /,
		)
		expect(statements[0].text).toMatch(
			/on conflict \(name, identifier\) do nothing returning outbox_event_id$/,
		)
		// the repeated fact once (its last publish); the two without identifier both
		expect(statements[0].values).toHaveLength(4 * 6)
		expect(statements[0].values.filter((value) => value === true)).toHaveLength(
			4,
		)
		// the database already held the second row written: only the others come back
		expect(rows.map((row) => row.name).sort()).toEqual([
			'iam.role_deleted',
			'iam.role_deleted',
			'iam.role_updated',
		])
		expect(rows.map((row) => row.outboxEventId)).toEqual(written)
		// each row's id is the table's own prefixed id, generated here: text,
		// never cast, and distinct per row
		for (const row of rows) {
			expect(row.outboxEventId).toMatch(/^obx_[0-9A-Za-z]{24}$/)
		}
		expect(new Set(rows.map((row) => row.outboxEventId)).size).toBe(rows.length)
	})

	it('keeps the last publish of a fact, and chunks a large transaction under the parameter limit', async () => {
		const store = new OutboxStore(fakeSql())
		const { executor, statements } = fakeExecutor((statement) =>
			statement.values
				.filter((_, index) => index % 6 === 0)
				.map((id) => ({
					outbox_event_id: id,
				})),
		)
		const first = {
			...event('iam.role_updated', 'role-1#t1'),
			detail: 'stale',
		}
		const last = {
			...event('iam.role_updated', 'role-1#t1'),
			detail: 'final',
		}
		const many = Array.from(
			{
				length: OUTBOX_INSERT_CHUNK + 1,
			},
			(_, index) => event('iam.role_created', `role-${index}`),
		)

		const rows = await store.insert(
			executor,
			[
				first,
				last,
				...many,
			],
			false,
		)

		expect(statements).toHaveLength(2)
		expect(rows).toHaveLength(OUTBOX_INSERT_CHUNK + 2)
		expect(rows.find((row) => row.name === 'iam.role_updated')?.detail).toBe(
			'final',
		)
	})

	it('runs nothing for no event', async () => {
		const { executor, statements } = fakeExecutor()
		expect(
			await new OutboxStore(fakeSql()).insert(executor, [], false),
		).toEqual([])
		expect(statements).toEqual([])
	})
})

describe('OutboxStore after the commit', () => {
	it('marks only unsent rows sent, and nothing for no id', async () => {
		const store = new OutboxStore(fakeSql())
		const { executor, statements } = fakeExecutor()

		await store.markSent(executor, [])
		await store.markSent(executor, [
			'a',
			'b',
		])

		expect(statements).toHaveLength(1)
		expect(statements[0].text).toBe(
			'update outbox_event set sent_at = clock_timestamp(), claimed_until = null, last_error = null where outbox_event_id in $1 and sent_at is null',
		)
		expect(statements[0].values).toEqual([
			[
				'a',
				'b',
			],
		])
	})

	it('claims the oldest unsent rows past the wait, skipping locked ones, under a lease', async () => {
		const store = new OutboxStore(fakeSql())
		const { executor, statements } = fakeExecutor(() => [
			{
				attempts: 2,
				detail: 'd',
				identifier: null,
				name: 'n',
				outbox_event_id: 'id-1',
				source: 's',
			},
		])

		const rows = await store.claim(executor, {
			leaseSeconds: 120,
			limit: 100,
			olderThanSeconds: 60,
		})

		expect(statements[0].text).toContain(
			'where sent_at is null and created_at < clock_timestamp() - make_interval(secs => $2) and attempts < $3 and (claimed_until is null or claimed_until < clock_timestamp()) order by created_at limit $4 for update skip locked',
		)
		expect(statements[0].values).toEqual([
			120,
			60,
			OUTBOX_MAX_ATTEMPTS,
			100,
		])
		expect(rows).toEqual([
			{
				attempts: 2,
				detail: 'd',
				name: 'n',
				outboxEventId: 'id-1',
				source: 's',
			},
		])
	})

	it('hands back the identifier a fact was stored with', async () => {
		const store = new OutboxStore(fakeSql())
		const { executor } = fakeExecutor(() => [
			{
				attempts: '1',
				detail: 'd',
				identifier: 'role-1',
				name: 'n',
				outbox_event_id: 'id-1',
				source: 's',
			},
		])

		expect(
			await store.claim(executor, {
				leaseSeconds: 120,
				limit: 100,
				olderThanSeconds: 60,
			}),
		).toEqual([
			{
				attempts: 1,
				detail: 'd',
				identifier: 'role-1',
				name: 'n',
				outboxEventId: 'id-1',
				source: 's',
			},
		])
	})

	it('counts nothing waiting when the count answers no row', async () => {
		expect(
			await new OutboxStore(fakeSql()).pending(fakeExecutor().executor),
		).toEqual({
			count: 0,
			oldestSeconds: 0,
			parked: 0,
		})
	})

	it('records a failure, deletes old sent rows and counts what waits', async () => {
		const store = new OutboxStore(fakeSql())
		const { executor, statements } = fakeExecutor((statement) =>
			statement.text.startsWith('delete')
				? [
						{
							outbox_event_id: 'x',
						},
					]
				: statement.text.startsWith('select')
					? [
							{
								count: 3,
								oldest: 75,
								parked: 1,
							},
						]
					: [],
		)

		await store.markFailed(executor, 'id-1', 'boom')
		expect(
			await store.deleteSent(executor, {
				limit: 1000,
				olderThanSeconds: 259_200,
			}),
		).toBe(1)
		expect(await store.pending(executor)).toEqual({
			count: 3,
			oldestSeconds: 75,
			parked: 1,
		})
		expect(statements[0].text).toBe(
			'update outbox_event set last_error = left($1, 1000) where outbox_event_id = $2 and sent_at is null',
		)
		expect(statements[1].text).toContain(
			'where sent_at < clock_timestamp() - make_interval(secs => $1) order by sent_at limit $2 for update skip locked',
		)
	})
})
