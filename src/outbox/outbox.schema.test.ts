import {
	createSchemaBuilder,
	materializeSchema,
} from '@turystack/nestjs-database/postgresql'
import { getTableConfig } from 'drizzle-orm/pg-core'
import { describe, expect, it } from 'vitest'

import {
	eventOutboxTables,
	OUTBOX_EVENT_ID_PREFIX,
} from '@/outbox/outbox.schema.js'

describe('eventOutboxTables', () => {
	it('keys each row by the prefix nestjs-database reserves for it, as text', () => {
		const tables = materializeSchema(eventOutboxTables(createSchemaBuilder()))
		const config = getTableConfig(tables.outbox_event)
		const id = config.columns.find(
			(column) => column.name === 'outbox_event_id',
		)

		expect(OUTBOX_EVENT_ID_PREFIX).toBe('obx')
		expect(id?.primary).toBe(true)
		expect(id?.notNull).toBe(true)
		expect(id?.getSQLType()).toBe('text COLLATE "C"')
	})

	it('is refused nowhere: a project spreading it beside its own tables boots', () => {
		const builder = createSchemaBuilder()

		expect(() =>
			materializeSchema({
				...eventOutboxTables(builder),
				invoice: builder.table({
					invoice_id: builder.id('inv'),
				}),
			}),
		).not.toThrow()
	})

	it('keeps its prefix to itself: a project table claiming obx is refused', () => {
		const builder = createSchemaBuilder()

		expect(() =>
			materializeSchema({
				...eventOutboxTables(builder),
				invoice: builder.table({
					invoice_id: builder.id(OUTBOX_EVENT_ID_PREFIX),
				}),
			}),
		).toThrow(/reserved for "outbox_event" of @turystack\/nestjs-events/)
	})
})
