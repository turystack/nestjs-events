import { runWithContext } from '@turystack/nestjs-context'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { decodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'
import { PublisherService } from '@/publisher/publisher.service.js'

type Statement = {
	text: string
	values: unknown[]
}

/** One fake transaction at a time: its state, its hooks. */
const transaction = vi.hoisted(() => ({
	after: [] as (() => unknown)[],
	before: [] as ((handle: unknown) => unknown)[],
	state: undefined as Map<symbol, unknown> | undefined,
}))

/** Which optional peers the app resolves. */
const peers = vi.hoisted(() => ({
	context: true,
	database: true,
	drizzle: true,
}))

vi.mock('@/context.js', async (original) => {
	const actual = await original<typeof import('@/context.js')>()
	class DatabaseService {}
	const sql = (strings: TemplateStringsArray, ...values: unknown[]) => {
		const statement: Statement = {
			text: '',
			values: [],
		}
		strings.forEach((part, index) => {
			statement.text += part
			if (index < values.length) {
				const value = values[index] as Statement
				if (value && typeof value === 'object' && 'text' in value) {
					statement.text += value.text
					statement.values.push(...value.values)
				} else {
					statement.values.push(value)
					statement.text += `$${statement.values.length}`
				}
			}
		})
		return statement
	}
	return {
		...actual,
		resolveAfterCommit: async () => (work: () => void) => {
			if (!transaction.state) {
				return false
			}
			transaction.after.push(work)
			return true
		},
		resolveOutboxDatabaseHooks: async () =>
			peers.database
				? {
						DatabaseService,
						isInTestContext: () => false,
						onAfterCommit: (hook: () => unknown) => {
							transaction.after.push(hook)
							return true
						},
						onBeforeCommit: (hook: (handle: unknown) => unknown) => {
							transaction.before.push(hook)
							return true
						},
						transactionState: <T>(key: symbol, create: () => T) => {
							if (!transaction.state) {
								return undefined
							}
							if (!transaction.state.has(key)) {
								transaction.state.set(key, create())
							}
							return transaction.state.get(key) as T
						},
					}
				: undefined,
		resolvePublishOrigin: async () =>
			peers.context ? actual.resolvePublishOrigin() : undefined,
		resolveSqlTag: async () => (peers.drizzle ? sql : undefined),
	}
})

const RoleCreated = defineEvent(
	'iam.role_created',
	z.object({
		identifier: z.string(),
		name: z.string(),
	}),
)

function database(options: { execute?: boolean; table?: boolean } = {}) {
	const statements: Statement[] = []
	const client = {
		execute: async (query: Statement) => {
			statements.push(query)
			if (query.text.startsWith('insert')) {
				// the database wrote every row: hand each id back
				return {
					rows: query.values
						.filter((_, index) => index % 6 === 0)
						.map((id) => ({
							outbox_event_id: id,
						})),
				}
			}
			return {
				rows: [],
			}
		},
	}
	const service = {
		hasTable: (name: string) =>
			(options.table ?? true) && name === 'outbox_event',
		raw: options.execute === false ? {} : client,
	}
	return {
		client,
		moduleRef: {
			get: (token: { name?: string }) => {
				if (token.name !== 'DatabaseService') {
					throw new Error('not provided')
				}
				return service
			},
		},
		statements,
	}
}

async function commit(work: () => void) {
	transaction.state = new Map()
	work()
	for (const hook of transaction.before) {
		await hook(database().client)
	}
	transaction.state = undefined
	for (const hook of transaction.after) {
		await hook()
	}
}

function bus() {
	const publish = vi.fn<PublisherAdapter['publish']>(async () => undefined)
	const adapter: PublisherAdapter = {
		publish,
		source: 'acme',
	}
	return {
		adapter,
		publish,
	}
}

beforeEach(() => {
	transaction.after = []
	transaction.before = []
	transaction.state = undefined
	peers.context = true
	peers.database = true
	peers.drizzle = true
})

describe('PublisherService — the transactional outbox', () => {
	it('writes the event in the transaction, sends it after the commit with its stored detail and marks it sent', async () => {
		const { adapter, publish } = bus()
		const { moduleRef, statements } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, {
				identifier: 'role-1:t1',
				name: 'admin',
			})
			expect(publish).not.toHaveBeenCalled()
		})
		await service.flush()

		expect(publish).toHaveBeenCalledTimes(1)
		const sent = publish.mock.calls[0][0]
		expect(sent).toMatchObject({
			name: 'iam.role_created',
			source: 'acme',
		})
		expect(decodePayload(JSON.parse(sent.detail ?? '')).body).toEqual({
			identifier: 'role-1:t1',
			name: 'admin',
		})
		expect(statements.map((statement) => statement.text.split(' ')[0])).toEqual(
			[
				'update',
			],
		)
		expect(statements[0].text).toContain('set sent_at = clock_timestamp()')
	})

	it('stores the actor block of the operation in the outbox detail, so the relay resends who acted', async () => {
		const { adapter, publish } = bus()
		const { moduleRef } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			;(
				runWithContext as unknown as (
					context: Record<string, unknown>,
					callback: () => void,
				) => void
			)(
				{
					actor: {
						client: 'console',
						id: 'usr_1',
						sessionId: 'ses_1',
					},
					correlationId: 'req-obx',
				},
				() =>
					service.publish(RoleCreated, {
						identifier: 'role-1',
						name: 'admin',
					}),
			)
		})
		await service.flush()

		const decoded = decodePayload(
			JSON.parse(publish.mock.calls[0][0].detail ?? ''),
		)
		expect(decoded.correlationId).toBe('req-obx')
		expect(decoded.actor).toEqual({
			actor_kind: 'user',
			actor_user_id: 'usr_1',
			client: 'console',
			ip_address: null,
			session_id: 'ses_1',
			user_agent: null,
		})
		expect(decoded.publishedAt).toMatch(/^\d{4}-/)
	})

	it('writes an event a later before-commit hook publishes, after the first insert ran', async () => {
		const { adapter, publish } = bus()
		const { moduleRef } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, {
				identifier: 'role-1',
				name: 'admin',
			})
			// queued after the outbox's own hook, as an audit or i18n hook would be
			transaction.before.push(() => {
				service.publish(RoleCreated, {
					identifier: 'role-2',
					name: 'viewer',
				})
			})
		})
		await service.flush()

		expect(
			publish.mock.calls.map(
				([input]) =>
					(
						decodePayload(JSON.parse(input.detail ?? '')).body as {
							identifier: string
						}
					).identifier,
			),
		).toEqual([
			'role-1',
			'role-2',
		])
	})

	it('sends nothing and marks nothing when the transaction rolls back', async () => {
		const { adapter, publish } = bus()
		const { moduleRef, statements } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		transaction.state = new Map()
		service.publish(RoleCreated, {
			identifier: 'role-1',
			name: 'admin',
		})
		// rolled back: neither hook runs
		transaction.state = undefined
		await service.flush()

		expect(publish).not.toHaveBeenCalled()
		expect(statements).toEqual([])
	})

	it('leaves a row the bus refused unmarked, for the relay', async () => {
		const { adapter, publish } = bus()
		publish.mockRejectedValueOnce(new Error('throttled'))
		const { moduleRef, statements } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, {
				identifier: 'role-1',
				name: 'admin',
			})
		})
		await service.flush()

		expect(publish).toHaveBeenCalledTimes(1)
		expect(statements).toEqual([])
	})

	it('publishes at once outside a transaction, as before', async () => {
		const { adapter, publish } = bus()
		const { moduleRef } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		service.publish(RoleCreated, {
			identifier: 'role-1',
			name: 'admin',
		})
		await service.flush()

		expect(publish).toHaveBeenCalledWith(
			expect.objectContaining({
				data: {
					identifier: 'role-1',
					name: 'admin',
				},
				name: 'iam.role_created',
			}),
		)
	})

	it('refuses to boot on a PostgreSQL schema without the outbox table', async () => {
		const { moduleRef } = database({
			table: false,
		})
		const service = new PublisherService(bus().adapter, moduleRef as never)

		await expect(service.onModuleInit()).rejects.toThrow(
			/no outbox_event table — spread eventOutboxTables\(schema\)/,
		)
	})

	it('keeps the after-commit send on an engine with no SQL (DynamoDB)', async () => {
		const { adapter, publish } = bus()
		const { moduleRef } = database({
			execute: false,
			table: false,
		})
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, {
				identifier: 'role-1',
				name: 'admin',
			})
		})
		await service.flush()

		expect(publish).toHaveBeenCalledWith(
			expect.objectContaining({
				data: {
					identifier: 'role-1',
					name: 'admin',
				},
			}),
		)
	})

	it('writes no outbox for the in-process transport (memory)', async () => {
		const { moduleRef, statements } = database()
		const receive = vi.fn()
		const adapter: PublisherAdapter = {
			publish: vi.fn(async () => undefined),
			receiveLocally: receive,
		}
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, {
				identifier: 'role-1',
				name: 'admin',
			})
		})
		await service.flush()

		expect(adapter.publish).toHaveBeenCalledTimes(1)
		expect(statements).toEqual([])
	})

	it('boots with no outbox when the app has no DatabaseModule', async () => {
		const { adapter, publish } = bus()
		const service = new PublisherService(adapter, {
			get: () => {
				throw new Error('not provided')
			},
		} as never)
		await service.onModuleInit()

		service.publish(RoleCreated, {
			identifier: 'role-1',
			name: 'admin',
		})
		await service.flush()
		expect(publish).toHaveBeenCalledTimes(1)
	})
})

describe('PublisherService — an app without the optional peers', () => {
	const fact = {
		identifier: 'role-1',
		name: 'admin',
	}

	it('sends after the commit, with no outbox, when there is no database library or no database', async () => {
		for (const withLibrary of [
			false,
			true,
		]) {
			transaction.after = []
			peers.database = withLibrary

			const { adapter, publish } = bus()
			const service = new PublisherService(adapter, {
				get: () => undefined,
			} as never)
			await service.onModuleInit()

			await commit(() => {
				service.publish(RoleCreated, fact)
				expect(publish).not.toHaveBeenCalled()
			})
			await service.flush()

			expect(publish).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					data: fact,
				}),
			)
		}
	})

	it('refuses to boot when the outbox cannot write: no drizzle-orm', async () => {
		peers.drizzle = false

		const service = new PublisherService(
			bus().adapter,
			database().moduleRef as never,
		)

		await expect(service.onModuleInit()).rejects.toThrow(
			'the outbox writes through drizzle-orm, which this app does not resolve',
		)
	})

	it('publishes at the runtime’s own time without nestjs-context', async () => {
		peers.context = false

		const { adapter, publish } = bus()
		const service = new PublisherService(adapter)
		const before = Date.now()
		await service.onModuleInit()

		service.publish(RoleCreated, fact)
		await service.flush()

		const publishedAt = Date.parse(publish.mock.calls[0][0].publishedAt ?? '')

		expect(publishedAt).toBeGreaterThanOrEqual(before)
		expect(publishedAt).toBeLessThanOrEqual(Date.now())
	})

	it('writes an empty source for a bus that names none', async () => {
		const { moduleRef } = database()
		const publish = vi.fn<PublisherAdapter['publish']>(async () => undefined)
		const service = new PublisherService(
			{
				publish,
			},
			moduleRef as never,
		)
		await service.onModuleInit()

		await commit(() => {
			service.publish(RoleCreated, fact)
		})
		await service.flush()

		expect(publish).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				source: '',
			}),
		)
	})
})

describe('PublisherService — an event above the bus limit', () => {
	it('throws in the request, before the commit: nothing is written or sent', async () => {
		const { adapter, publish } = bus()
		const { moduleRef, statements } = database()
		const service = new PublisherService(adapter, moduleRef as never)
		await service.onModuleInit()

		await expect(
			commit(() => {
				service.publish(RoleCreated, {
					identifier: 'role-1',
					name: 'a'.repeat(1_100_000),
				})
			}),
		).rejects.toThrow(/'iam.role_created' has \d+ bytes, above the 1000000/)

		expect(transaction.before).toEqual([])
		expect(statements).toEqual([])
		expect(publish).not.toHaveBeenCalled()
	})
})
