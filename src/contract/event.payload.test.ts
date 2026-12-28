import { describe, expect, expectTypeOf, it } from 'vitest'
import { z } from 'zod'

import { defineEvent, type PublishInput } from '@/contract/event.js'
import {
	assertEventFits,
	declaredFields,
	EVENT_MAX_BYTES,
	EventTooLargeError,
	eventPayloadOf,
} from '@/contract/event.payload.js'
import { eventIdentifierSchema } from '@/contract/event-identifier.js'

const NOW = new Date('2026-12-21T12:00:00.000Z')
const PAID_AT = new Date('2026-12-20T09:30:00.000Z')

const actorSchema = z.strictObject({
	client: z
		.enum([
			'console',
			'mobile',
		])
		.nullable(),
	ip_address: z.string().nullable(),
	kind: z.enum([
		'user',
		'operator',
		'system',
	]),
	session_id: z.string().nullable(),
	user_agent: z.string().nullable(),
	user_id: z.string().nullable(),
})

const invoiceSchema = z.strictObject({
	actor: actorSchema,
	amount: z.number(),
	identifier: eventIdentifierSchema,
	invoice_id: z.string(),
	occurred_at: z.date(),
})

const InvoicePaid = defineEvent('billing.invoice_paid', invoiceSchema, {
	identifier: (fact) => [
		fact.invoice_id,
		'paid',
	],
})

const SYSTEM = {
	client: null,
	ip_address: null,
	kind: 'system',
	session_id: null,
	user_agent: null,
	user_id: null,
}

const origin = {
	context: undefined,
	now: NOW,
}

describe('declaredFields', () => {
	it('keeps what the schema declares, at any depth', () => {
		const schema = z.object({
			address: z.object({
				city: z.string(),
			}),
			lines: z.array(
				z.object({
					line_id: z.string(),
				}),
			),
			paid_at: z.date().nullable(),
			prices: z.record(
				z.string(),
				z.object({
					amount: z.number(),
				}),
			),
			range: z.tuple([
				z.object({
					from: z.number(),
				}),
			]),
		})

		expect(
			declaredFields(schema, {
				address: {
					city: 'Fortaleza',
					password_hash: 'x',
				},
				lines: [
					{
						cost: 1,
						line_id: 'line-1',
					},
				],
				paid_at: PAID_AT,
				password_hash: 'x',
				prices: {
					brl: {
						amount: 1,
						cost: 2,
					},
				},
				range: [
					{
						from: 1,
						to: 2,
					},
				],
			}),
		).toEqual({
			address: {
				city: 'Fortaleza',
			},
			lines: [
				{
					line_id: 'line-1',
				},
			],
			paid_at: PAID_AT,
			prices: {
				brl: {
					amount: 1,
				},
			},
			range: [
				{
					from: 1,
				},
			],
		})
	})

	it('sees through optional, nullable, default, lazy and a transform', () => {
		const inner = z.object({
			city: z.string(),
		})
		const value = {
			city: 'Recife',
			zip: '1',
		}

		for (const schema of [
			inner.optional(),
			inner.nullable(),
			inner.default({
				city: 'x',
			}),
			z.lazy(() => inner),
			inner.transform((address) => address.city),
		]) {
			expect(declaredFields(schema, value)).toEqual({
				city: 'Recife',
			})
		}
	})

	it('keeps the values as given: a transform runs on the consumer only', () => {
		const schema = z.object({
			total: z.string().transform(Number),
		})

		expect(
			declaredFields(schema, {
				total: '7',
			}),
		).toEqual({
			total: '7',
		})
	})

	it('reads the getters of an entity, and leaves out what is undefined', () => {
		class Invoice {
			readonly _secret = 'x'
			readonly note = undefined
			get invoice_id() {
				return 'invoice-1'
			}
		}

		expect(
			declaredFields(
				z.strictObject({
					invoice_id: z.string(),
					note: z.string().optional(),
				}),
				new Invoice(),
			),
		).toEqual({
			invoice_id: 'invoice-1',
		})
	})

	it('takes the option of a union that accepts the value and keeps the most of it', () => {
		const schema = z.union([
			z.object({
				kind: z.literal('card'),
			}),
			z.object({
				brand: z.string(),
				kind: z.literal('card'),
			}),
			z.object({
				key: z.string(),
				kind: z.literal('pix'),
			}),
		])

		expect(
			declaredFields(schema, {
				brand: 'visa',
				kind: 'card',
				number: '4111',
			}),
		).toEqual({
			brand: 'visa',
			kind: 'card',
		})
	})

	it('joins both sides of an intersection', () => {
		const schema = z.intersection(
			z.object({
				a: z.number(),
			}),
			z.object({
				b: z.number(),
			}),
		)

		expect(
			declaredFields(schema, {
				a: 1,
				b: 2,
				c: 3,
			}),
		).toEqual({
			a: 1,
			b: 2,
		})
	})

	it('leaves alone what no schema describes, for the validation to judge', () => {
		const loose = {
			extra: 1,
			id: 'x',
		}

		expect(
			declaredFields(
				z.looseObject({
					id: z.string(),
				}),
				loose,
			),
		).toBe(loose)
		expect(declaredFields(z.object({}), 'text')).toBe('text')
		expect(declaredFields(z.array(z.string()), loose)).toBe(loose)
		expect(
			declaredFields(
				z.union([
					z.string(),
				]),
				loose,
			),
		).toBe(loose)
		expect(declaredFields(z.unknown(), loose)).toBe(loose)
	})
})

describe('eventPayloadOf', () => {
	it('publishes a whole row: declared fields, and the three the publisher knows', () => {
		const payload = eventPayloadOf(
			InvoicePaid,
			{
				amount: 100,
				invoice_id: 'invoice-1',
				stripe_secret: 'x',
			},
			origin,
		)

		expect(payload).toEqual({
			actor: SYSTEM,
			amount: 100,
			identifier: 'invoice-1#paid',
			invoice_id: 'invoice-1',
			occurred_at: NOW,
		})
		expect(invoiceSchema.safeParse(payload).success).toBe(true)
	})

	it('names the person of the operation, and never a user agent', () => {
		expect(
			eventPayloadOf(
				InvoicePaid,
				{
					amount: 100,
					invoice_id: 'invoice-1',
				},
				{
					context: {
						actor: {
							client: 'console',
							id: 'user-1',
							kind: 'operator',
							sessionId: 'session-1',
						},
						ipAddress: '10.0.0.1',
						userAgent: 'Mozilla/5.0',
					},
					now: NOW,
				},
			),
		).toMatchObject({
			actor: {
				client: 'console',
				ip_address: '10.0.0.1',
				kind: 'operator',
				session_id: 'session-1',
				user_agent: null,
				user_id: 'user-1',
			},
		})
	})

	it('is the system for a provider’s webhook, and drops a client the event does not know', () => {
		const actorOf = (context: object) =>
			(
				eventPayloadOf(
					InvoicePaid,
					{
						amount: 1,
						invoice_id: 'invoice-1',
					},
					{
						context,
						now: NOW,
					},
				) as {
					actor: unknown
				}
			).actor

		expect(
			actorOf({
				provider: 'stripe',
			}),
		).toEqual(SYSTEM)
		// The envelope's rule: the provider wins, whoever else the context names.
		expect(
			actorOf({
				actor: {
					id: 'user-1',
				},
				provider: 'stripe',
			}),
		).toEqual(SYSTEM)
		expect(
			actorOf({
				actor: {
					id: ' ',
				},
			}),
		).toEqual(SYSTEM)
		expect(
			actorOf({
				actor: {
					client: 'watch',
					id: 'user-1',
				},
			}),
		).toEqual({
			...SYSTEM,
			kind: 'user',
			user_id: 'user-1',
		})
	})

	it('keeps what the caller says: the fact happened when the provider says', () => {
		expect(
			eventPayloadOf(
				InvoicePaid,
				{
					actor: SYSTEM,
					amount: 100,
					identifier: 'evt_1',
					invoice_id: 'invoice-1',
					occurred_at: PAID_AT,
				},
				{
					context: {
						actor: {
							id: 'user-1',
						},
					},
					now: NOW,
				},
			),
		).toMatchObject({
			actor: SYSTEM,
			identifier: 'evt_1',
			occurred_at: PAID_AT,
		})
	})

	it('fills nothing the event makes optional or does not declare', () => {
		const Renamed = defineEvent(
			'iam.renamed',
			z.object({
				actor: actorSchema.optional(),
				name: z.string(),
				occurred_at: z.date().nullish(),
			}),
		)

		expect(
			eventPayloadOf(
				Renamed,
				{
					name: 'x',
				},
				origin,
			),
		).toEqual({
			name: 'x',
		})
	})

	it('leaves a missing identifier missing when the event does not say how to build it', () => {
		const Plain = defineEvent('billing.plain', invoiceSchema)

		expect(
			eventPayloadOf(
				Plain,
				{
					amount: 1,
					invoice_id: 'invoice-1',
				},
				origin,
			),
		).not.toHaveProperty('identifier')
	})

	it('writes occurred_at as text when the event declares text', () => {
		const Logged = defineEvent(
			'iam.logged',
			z.object({
				occurred_at: z.iso.datetime(),
			}),
		)

		expect(eventPayloadOf(Logged, {}, origin)).toEqual({
			occurred_at: NOW.toISOString(),
		})
	})

	it('reads a field whose input is unknown as what it validates to', () => {
		const idSchema = z.unknown().transform((value) => value as `otp_${string}`)
		const Consumed = defineEvent(
			'iam.otp_consumed',
			z.object({
				identifier: z.string(),
				otp_id: idSchema,
				session_id: idSchema.optional(),
			}),
			{
				identifier: (otp) => {
					expectTypeOf(otp.otp_id).toEqualTypeOf<`otp_${string}`>()

					return [
						otp.otp_id,
						'consumed',
					]
				},
			},
		)

		expect(
			Consumed.identifier({
				otp_id: 'otp_1',
			}),
		).toEqual([
			'otp_1',
			'consumed',
		])
	})

	it('derives the identifier from the fact, never from the filled clock', () => {
		const Careless = defineEvent('billing.careless', invoiceSchema, {
			identifier: (fact) => [
				(
					fact as unknown as {
						occurred_at: Date
					}
				).occurred_at,
			],
		})

		expect(() =>
			eventPayloadOf(
				Careless,
				{
					amount: 1,
					invoice_id: 'invoice-1',
				},
				origin,
			),
		).toThrow('part 0 is undefined')
	})

	it('fills each option of a union with what that option declares', () => {
		const Settled = defineEvent(
			'billing.settled',
			z.discriminatedUnion('kind', [
				z.strictObject({
					kind: z.literal('paid'),
					occurred_at: z.date(),
				}),
				z.strictObject({
					kind: z.literal('void'),
				}),
			]),
		)

		expect(
			eventPayloadOf(
				Settled,
				{
					kind: 'paid',
				},
				origin,
			),
		).toEqual({
			kind: 'paid',
			occurred_at: NOW,
		})
		expect(
			eventPayloadOf(
				Settled,
				{
					kind: 'void',
				},
				origin,
			),
		).toEqual({
			kind: 'void',
		})
	})

	it('asks only the option the given values fit what is missing', () => {
		const Moved = defineEvent(
			'billing.moved',
			z.discriminatedUnion('kind', [
				z.strictObject({
					kind: z.literal('paid'),
					occurred_at: z.date(),
				}),
				z.strictObject({
					kind: z.literal('void'),
					occurred_at: z.date().optional(),
				}),
			]),
		)
		const payloadOf = (kind: 'paid' | 'void') =>
			eventPayloadOf(
				Moved,
				{
					kind,
				},
				origin,
			)

		expect(payloadOf('paid')).toEqual({
			kind: 'paid',
			occurred_at: NOW,
		})
		expect(payloadOf('void')).toEqual({
			kind: 'void',
		})
	})

	it('builds a declared identifier even where the schema makes it optional', () => {
		const Closed = defineEvent(
			'billing.closed',
			z.strictObject({
				identifier: eventIdentifierSchema.optional(),
				invoice_id: z.string(),
			}),
			{
				identifier: (fact) => [
					fact.invoice_id,
					'closed',
				],
			},
		)

		expect(
			eventPayloadOf(
				Closed,
				{
					invoice_id: 'invoice-1',
				},
				origin,
			),
		).toMatchObject({
			identifier: 'invoice-1#closed',
		})
	})

	it('hands the identifier a coerced field as its type says, and leaves a refused value to the validation', () => {
		const Booked = defineEvent(
			'agenda.booked',
			z.strictObject({
				at: z.coerce.date(),
				identifier: eventIdentifierSchema,
				note: z.string(),
			}),
			{
				identifier: (fact) => [
					String(fact.at.getTime()),
					fact.note.trim(),
				],
			},
		)
		const payloadOf = (data: object) => eventPayloadOf(Booked, data, origin)

		expect(
			payloadOf({
				at: NOW.toISOString(),
				note: 'lesson',
			}),
		).toEqual({
			at: NOW.toISOString(),
			identifier: `${NOW.getTime()}#lesson`,
			note: 'lesson',
		})
		expect(
			payloadOf({
				at: NOW,
				note: 7,
			}),
		).toEqual({
			at: NOW,
			note: 7,
		})
	})

	it('passes through a payload that is no object', () => {
		expect(eventPayloadOf(defineEvent('x.y', z.string()), 'text', origin)).toBe(
			'text',
		)
		expect(eventPayloadOf(InvoicePaid, null, origin)).toBeNull()
	})
})

describe('PublishInput', () => {
	it('lets the caller leave out only what the publisher fills', () => {
		type Input = PublishInput<typeof InvoicePaid>

		expectTypeOf<Pick<Input, 'amount' | 'invoice_id'>>().toExtend<Input>()
		expectTypeOf<{
			amount: number
		}>().not.toExtend<Input>()

		const Plain = defineEvent('billing.plain', invoiceSchema)
		expectTypeOf<{
			amount: number
			invoice_id: string
		}>().not.toExtend<PublishInput<typeof Plain>>()
	})
})

describe('assertEventFits', () => {
	it('measures bytes, not characters', () => {
		const half = 'é'.repeat(EVENT_MAX_BYTES / 2)

		expect(() => assertEventFits('x.y', half)).not.toThrow()
		expect(() => assertEventFits('x.y', `${half}a`)).toThrow(EventTooLargeError)
	})
})
