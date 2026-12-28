import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import {
	defineEvent,
	type EventContract,
	type EventPayload,
} from '@/contract/event.js'

const schema = z.object({
	identifier: z.string(),
	plan: z.string().default('free'),
})

const SubscriptionCreated = defineEvent('subscription.created', schema)

describe('defineEvent', () => {
	it('returns exactly { name, schema }', () => {
		// The consumer side reads this shape structurally; an extra key would be
		// invisible to it and a missing one would break it.
		expect(Object.keys(SubscriptionCreated).sort()).toEqual([
			'name',
			'schema',
		])
		expect(SubscriptionCreated.name).toBe('subscription.created')
		expect(SubscriptionCreated.schema).toBe(schema)
	})

	it('is frozen, so a contract cannot be renamed at runtime', () => {
		expect(Object.isFrozen(SubscriptionCreated)).toBe(true)
	})

	it('rejects an empty name, which EventBridge would refuse as DetailType', () => {
		expect(() => defineEvent('', schema)).toThrow('non-empty name')
	})

	it('keeps the name literal and the schema type', () => {
		expectTypeOf(
			SubscriptionCreated.name,
		).toEqualTypeOf<'subscription.created'>()
		expectTypeOf(SubscriptionCreated).toEqualTypeOf<
			EventContract<'subscription.created', typeof schema>
		>()
		expectTypeOf(SubscriptionCreated).toExtend<EventContract>()
	})

	it('types the payload as the schema output', () => {
		expectTypeOf<EventPayload<typeof SubscriptionCreated>>().toEqualTypeOf<{
			identifier: string
			plan: string
		}>()
	})

	it('is a structural { name, schema } — a plain object satisfies it', () => {
		const structural = {
			name: 'x',
			schema,
		}

		expectTypeOf(structural).toExtend<EventContract>()
	})
})
