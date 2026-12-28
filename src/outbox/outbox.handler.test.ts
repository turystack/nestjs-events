import { Test } from '@nestjs/testing'
import { DatabaseService } from '@turystack/nestjs-database'
import { LoggerService } from '@turystack/nestjs-logger'
import type { SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
	RelayEventOutboxHandler,
	RelayEventOutboxModule,
} from '@/outbox/outbox.handler.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'

const drizzle = vi.hoisted(() => ({
	installed: true,
}))

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send() {
			throw new Error('a test never reaches AWS')
		}
	},
	PutEventsCommand: class {},
}))

vi.mock('@/context.js', async (original) => {
	const actual = await original<typeof import('@/context.js')>()

	return {
		...actual,
		resolveSqlTag: async () =>
			drizzle.installed ? actual.resolveSqlTag() : undefined,
	}
})

const claimed = {
	attempts: 1,
	detail: '{"stored":true}',
	identifier: 'inv-1:paid',
	name: 'billing.invoice_paid',
	outbox_event_id: 'obx_1',
	source: 'acme',
}

/** The project's database: one row waits to be resent, `parked` never will. */
function database(parked = 0) {
	const dialect = new PgDialect()
	const statements: {
		params: unknown[]
		sql: string
	}[] = []

	return {
		service: {
			raw: {
				execute: async (query: SQL) => {
					const statement = dialect.sqlToQuery(query)

					statements.push(statement)

					if (statement.sql.includes('set claimed_until')) {
						return {
							rows: [
								claimed,
							],
						}
					}

					return {
						rows: statement.sql.startsWith('select')
							? [
									{
										count: parked,
										oldest: 0,
										parked,
									},
								]
							: [],
					}
				},
			},
		} as unknown as DatabaseService,
		statements,
	}
}

beforeEach(() => {
	drizzle.installed = true
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllEnvs()
})

describe('RelayEventOutboxHandler', () => {
	it('resends what was committed and never sent, as it was stored, and marks it sent', async () => {
		const { service, statements } = database()
		const publish = vi.fn<PublisherAdapter['publish']>(async () => undefined)
		const error = vi.spyOn(LoggerService.prototype, 'error')

		await new RelayEventOutboxHandler(service, {
			publish,
		}).execute()

		expect(publish).toHaveBeenCalledExactlyOnceWith({
			data: undefined,
			detail: claimed.detail,
			name: claimed.name,
			source: claimed.source,
		})
		expect(
			statements.find((statement) => statement.sql.includes('set sent_at'))
				?.params,
		).toContain('obx_1')
		expect(error).not.toHaveBeenCalled()
	})

	it('fails the run when the bus refuses an event, which stays in the outbox', async () => {
		const { service, statements } = database()

		await expect(
			new RelayEventOutboxHandler(service, {
				publish: async () => {
					throw new Error('throttled')
				},
			}).execute(),
		).rejects.toThrow(
			'1 outbox event(s) failed to send — they stay in the outbox for the next run',
		)
		expect(
			statements.find((statement) => statement.sql.includes('set last_error'))
				?.params,
		).toEqual(
			expect.arrayContaining([
				'throttled',
				'obx_1',
			]),
		)
		expect(
			statements.some((statement) => statement.sql.includes('set sent_at')),
		).toBe(false)
	})

	it('reports the rows out of attempts, which nothing resends on its own', async () => {
		const error = vi
			.spyOn(LoggerService.prototype, 'error')
			.mockImplementation(() => undefined)

		await new RelayEventOutboxHandler(database(2).service, {
			publish: async () => undefined,
		}).execute()

		expect(error).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining('Outbox rows out of attempts'),
			{
				parked: 2,
			},
		)
	})

	it('refuses to run without drizzle-orm', async () => {
		drizzle.installed = false

		await expect(
			new RelayEventOutboxHandler(database().service, {
				publish: async () => undefined,
			}).execute(),
		).rejects.toThrow('the outbox relay needs drizzle-orm')
	})
})

describe('the relay’s Lambda entry', () => {
	it('reads the outbox alone, on the database DATABASE_URL names', async () => {
		const url = 'postgres://acme:secret@database.invalid:6432/acme'

		vi.stubEnv('DATABASE_URL', url)
		vi.stubEnv('EVENT_BUS_NAME', 'test-acme-events')

		const app = await Test.createTestingModule({
			imports: [
				RelayEventOutboxModule,
			],
		}).compile()
		const service = app.get(DatabaseService)
		const { $client } = service.raw as unknown as {
			$client: {
				options: {
					connectionString?: string
				}
			}
		}

		expect($client.options.connectionString).toBe(url)
		expect(service.hasTable('outbox_event')).toBe(true)
		expect(service.hasTable('billing_invoice')).toBe(false)
		expect(app.get(RelayEventOutboxHandler)).toBeInstanceOf(
			RelayEventOutboxHandler,
		)
	})

	it('refuses to boot without the project’s DATABASE_URL, naming it', async () => {
		vi.stubEnv('DATABASE_URL', undefined)
		vi.stubEnv('EVENT_BUS_NAME', 'test-acme-events')

		const { handler } = await import(
			'@/event-outbox/relay-event-outbox.handler.js'
		)

		await expect(handler({}, {})).rejects.toThrow(
			"the outbox relay reads the project's database from DATABASE_URL, which is not set",
		)
	})
})
