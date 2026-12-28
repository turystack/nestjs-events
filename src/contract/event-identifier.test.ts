import { describe, expect, it } from 'vitest'

import {
	EVENT_IDENTIFIER_MAX_LENGTH,
	EVENT_IDENTIFIER_SEPARATOR,
	eventIdentifier,
	eventIdentifierSchema,
} from '@/contract/event-identifier.js'

const ROLE_ID = '0193b2c0-4a1c-7d10-9e21-5b6c7d8e9f02'

describe('eventIdentifier', () => {
	it('is the row id alone for a create', () => {
		expect(eventIdentifier(ROLE_ID)).toBe(ROLE_ID)
	})

	it('joins the parts with # in the order given', () => {
		expect(EVENT_IDENTIFIER_SEPARATOR).toBe('#')
		expect(eventIdentifier(ROLE_ID, 'paid')).toBe(`${ROLE_ID}#paid`)
		expect(eventIdentifier('paid', ROLE_ID)).not.toBe(
			eventIdentifier(ROLE_ID, 'paid'),
		)
	})

	it('renders a Date as its full ISO instant, milliseconds included', () => {
		const updatedAt = new Date('2026-12-06T12:00:00.123Z')

		expect(eventIdentifier(ROLE_ID, updatedAt)).toBe(
			`${ROLE_ID}#2026-12-06T12:00:00.123Z`,
		)
	})

	it('is deterministic: the same fact gives the same key', () => {
		const first = eventIdentifier(ROLE_ID, new Date(1_796_530_053_209), 3)
		const retry = eventIdentifier(ROLE_ID, new Date(1_796_530_053_209), 3)

		expect(retry).toBe(first)
	})

	it('tells apart two updates one millisecond apart', () => {
		expect(
			eventIdentifier(ROLE_ID, new Date('2026-12-06T12:00:00.123Z')),
		).not.toBe(eventIdentifier(ROLE_ID, new Date('2026-12-06T12:00:00.124Z')))
	})

	it('cannot tell apart two instants inside the same millisecond — the precision a Date holds', () => {
		// 123.4 ms and 123.9 ms both truncate to .123: the reason the update
		// recipe needs a per-row value written at millisecond precision and
		// strictly increasing, or a version counter.
		expect(eventIdentifier(ROLE_ID, new Date(1_796_530_053_123.4))).toBe(
			eventIdentifier(ROLE_ID, new Date(1_796_530_053_123.9)),
		)
	})

	it('takes a microsecond timestamp read as text untouched', () => {
		expect(eventIdentifier(ROLE_ID, '2026-12-06T12:00:00.123456Z')).toBe(
			`${ROLE_ID}#2026-12-06T12:00:00.123456Z`,
		)
	})

	it('renders numbers and bigints as decimal text', () => {
		expect(eventIdentifier(ROLE_ID, 7)).toBe(`${ROLE_ID}#7`)
		expect(eventIdentifier(ROLE_ID, 9_007_199_254_740_993n)).toBe(
			`${ROLE_ID}#9007199254740993`,
		)
	})

	it('escapes the separator, so a # inside a part never splits it', () => {
		expect(eventIdentifier('a#b', 'c')).toBe('a%23b#c')
		expect(eventIdentifier('a', 'b#c')).toBe('a#b%23c')
		expect(eventIdentifier('a#b', 'c')).not.toBe(eventIdentifier('a', 'b#c'))
	})

	it('escapes % before #, so an escape is never forged by the input', () => {
		expect(eventIdentifier('a%23b')).toBe('a%2523b')
		expect(eventIdentifier('a%23b')).not.toBe(eventIdentifier('a#b'))
	})

	it.each([
		[
			'an empty string',
			'',
		],
		[
			'a blank string',
			'   ',
		],
		[
			'undefined',
			undefined,
		],
		[
			'null',
			null,
		],
		[
			'NaN',
			Number.NaN,
		],
		[
			'Infinity',
			Number.POSITIVE_INFINITY,
		],
		[
			'an invalid Date',
			new Date('not a date'),
		],
	])('refuses %s as a part', (_label, part) => {
		expect(() => eventIdentifier(ROLE_ID, part as never)).toThrow(
			/^\[eventIdentifier\] part 1 /,
		)
	})

	it('refuses no parts at all', () => {
		expect(() => (eventIdentifier as (...parts: string[]) => string)()).toThrow(
			'at least one part',
		)
	})

	it('refuses a key above the maximum length', () => {
		const long = 'x'.repeat(EVENT_IDENTIFIER_MAX_LENGTH)

		expect(eventIdentifier(long)).toHaveLength(EVENT_IDENTIFIER_MAX_LENGTH)
		expect(() => eventIdentifier(long, 'y')).toThrow(
			`above ${EVENT_IDENTIFIER_MAX_LENGTH}`,
		)
	})
})

describe('eventIdentifierSchema', () => {
	it('accepts what eventIdentifier builds', () => {
		const identifier = eventIdentifier(
			ROLE_ID,
			new Date('2026-12-06T12:00:00.123Z'),
		)

		expect(eventIdentifierSchema.parse(identifier)).toBe(identifier)
	})

	it('refuses an empty key and one above the maximum', () => {
		expect(eventIdentifierSchema.safeParse('').success).toBe(false)
		expect(
			eventIdentifierSchema.safeParse(
				'x'.repeat(EVENT_IDENTIFIER_MAX_LENGTH + 1),
			).success,
		).toBe(false)
	})
})
