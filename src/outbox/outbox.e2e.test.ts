import { Injectable } from '@nestjs/common'
import { Test, type TestingModule } from '@nestjs/testing'
import {
	DatabaseModule,
	DatabaseService,
	defineDatabaseSchema,
	Transactional,
} from '@turystack/nestjs-database'
import { schemaStatements } from '@turystack/nestjs-database/testing'
import { type SQL, sql } from 'drizzle-orm'
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import { decodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import { eventIdentifierSchema } from '@/contract/event-identifier.js'
import { handler as relay } from '@/event-outbox/relay-event-outbox.handler.js'
import { eventOutboxTables } from '@/outbox/outbox.schema.js'
import { PublisherModule } from '@/publisher/publisher.module.js'
import { PublisherService } from '@/publisher/publisher.service.js'

/**
 * The outbox on a real PostgreSQL, and the relay through the entry the
 * workers stack deploys. The one thing replaced is the call to EventBridge.
 */
const URL =
	process.env.TEST_DATABASE_URL ??
	'postgres://turystack:turystack@localhost:5443/turystack_test'

type Entry = {
	Detail: string
	DetailType: string
	Source: string
}

const bus = vi.hoisted(() => ({
	entries: [] as Entry[],
	/** `lost`: the bus took the event and the answer never came back. */
	mode: 'up' as 'down' | 'lost' | 'up',
}))

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		async send(command: {
			input: {
				Entries: Entry[]
			}
		}) {
			if (bus.mode === 'down') {
				throw new Error('bus is down')
			}
			bus.entries.push(...command.input.Entries)
			if (bus.mode === 'lost') {
				throw new Error('socket hang up')
			}
			return {
				Entries: [],
				FailedEntryCount: 0,
			}
		}
	},
	PutEventsCommand: class {
		constructor(readonly input: unknown) {}
	},
}))

const InvoicePaid = defineEvent(
	'billing.invoice_paid',
	z.strictObject({
		identifier: eventIdentifierSchema,
		invoice_id: z.string(),
		occurred_at: z.date(),
	}),
	{
		identifier: (fact) => [
			fact.invoice_id,
			'paid',
		],
	},
)

const databaseSchema = defineDatabaseSchema((schema) => ({
	...eventOutboxTables(schema),
}))

@Injectable()
class PayInvoiceUseCase {
	constructor(private readonly publisherService: PublisherService) {}

	@Transactional()
	async execute(invoice_id: string, fails = false): Promise<void> {
		this.publisherService.publish(InvoicePaid, {
			invoice_id,
		})
		if (fails) {
			throw new Error('card refused')
		}
	}
}

type OutboxRow = {
	attempts: number
	identifier: string
	last_error: string | null
	sent_at: Date | string | null
}

let app: TestingModule
let useCase: PayInvoiceUseCase

function execute(query: SQL) {
	const raw = app.get(DatabaseService, {
		strict: false,
	}).raw as unknown as {
		execute(query: SQL): Promise<{
			rows: OutboxRow[]
		}>
	}
	return raw.execute(query)
}

async function rows(): Promise<OutboxRow[]> {
	return (await execute(sql`select * from outbox_event order by created_at`))
		.rows
}

/** What the relay waits for: a row nobody marked for a minute. */
async function letTimePass() {
	await execute(
		sql`update outbox_event set created_at = created_at - interval '5 minutes', claimed_until = claimed_until - interval '5 minutes'`,
	)
}

async function pay(invoice_id: string, fails = false) {
	await useCase.execute(invoice_id, fails)
	await app.get(PublisherService).flush()
}

const SCHEDULE = {
	detail: {},
	'detail-type': 'Scheduled Event',
	source: 'aws.scheduler',
}

beforeAll(async () => {
	vi.stubEnv('DATABASE_URL', URL)
	vi.stubEnv('EVENT_BUS_NAME', 'dev-acme-bus')

	app = await Test.createTestingModule({
		imports: [
			DatabaseModule.register({
				adapter: 'postgresql',
				postgresql: {
					url: URL,
				},
				schemaResolver: databaseSchema,
			}),
			PublisherModule.register({
				project: 'acme',
			}),
		],
		providers: [
			PayInvoiceUseCase,
		],
	}).compile()
	await app.init()
	useCase = app.get(PayInvoiceUseCase)

	await execute(sql`drop table if exists outbox_event`)

	for (const statement of schemaStatements(databaseSchema)) {
		await execute(sql.raw(statement))
	}
}, 30_000)

beforeEach(async () => {
	bus.entries.length = 0
	bus.mode = 'up'
	await execute(sql`truncate outbox_event`)
})

afterAll(async () => {
	if (app) {
		await execute(sql`drop table if exists outbox_event`)
		await app.close()
	}
	vi.unstubAllEnvs()
})

describe('the outbox, from the transaction to the relay', () => {
	it('writes the event with the commit, sends it and marks it: the relay has nothing to do', async () => {
		await pay('invoice-1')

		expect(bus.entries).toHaveLength(1)
		expect(await rows()).toEqual([
			expect.objectContaining({
				attempts: 0,
				identifier: 'invoice-1#paid',
				sent_at: expect.anything(),
			}),
		])

		await letTimePass()
		await relay(SCHEDULE, {})

		expect(bus.entries).toHaveLength(1)
	})

	it('leaves no event of a transaction that rolled back', async () => {
		await expect(pay('invoice-1', true)).rejects.toThrow('card refused')

		expect(await rows()).toEqual([])
		expect(bus.entries).toEqual([])
	})

	it('resends, with the same identifier, what died between the send and its mark', async () => {
		bus.mode = 'lost'
		await pay('invoice-1')
		expect(await rows()).toEqual([
			expect.objectContaining({
				sent_at: null,
			}),
		])

		bus.mode = 'up'
		await letTimePass()
		await relay(SCHEDULE, {})

		// twice on the bus, byte for byte: the consumer deduplicates it
		expect(bus.entries).toHaveLength(2)
		expect(bus.entries[1]).toEqual(bus.entries[0])
		expect(decodePayload(JSON.parse(bus.entries[1].Detail)).body).toMatchObject(
			{
				identifier: 'invoice-1#paid',
				invoice_id: 'invoice-1',
				occurred_at: expect.any(Date),
			},
		)
		expect(await rows()).toEqual([
			expect.objectContaining({
				attempts: 1,
				sent_at: expect.anything(),
			}),
		])

		await letTimePass()
		await relay(SCHEDULE, {})
		expect(bus.entries).toHaveLength(2)
	})

	it('fails the run while the bus is down, keeps the event, and sends it later', async () => {
		bus.mode = 'down'
		await pay('invoice-1')
		await letTimePass()

		await expect(relay(SCHEDULE, {})).rejects.toThrow('1 of 1 record(s) failed')
		expect(await rows()).toEqual([
			expect.objectContaining({
				attempts: 1,
				last_error: 'bus is down',
				sent_at: null,
			}),
		])

		bus.mode = 'up'
		await letTimePass()
		await relay(SCHEDULE, {})
		expect(bus.entries).toHaveLength(1)
	})

	it('parks an event out of attempts, for a person to look at', async () => {
		bus.mode = 'down'
		await pay('invoice-1')
		await execute(sql`update outbox_event set attempts = 10`)
		await letTimePass()

		bus.mode = 'up'
		await relay(SCHEDULE, {})

		expect(bus.entries).toEqual([])
		expect(await rows()).toEqual([
			expect.objectContaining({
				attempts: 10,
				sent_at: null,
			}),
		])
	})

	it('writes one event for a fact published by two transactions', async () => {
		await Promise.all([
			pay('invoice-1'),
			pay('invoice-1'),
		])

		expect(await rows()).toHaveLength(1)
		expect(bus.entries).toHaveLength(1)
	})
})
