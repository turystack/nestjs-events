import { Module } from '@nestjs/common'
import { LoggerService } from '@turystack/nestjs-logger'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import { encodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'
import type { ReceivedEvent } from '@/workers/workers.types.js'
import {
	checkWhere,
	type HandlerWhere,
	matchesWhere,
	WHERE_DETAIL_PATH,
	type WhereOf,
	whereDetailPattern,
} from '@/workers/workers.where.js'

// WorkersModule boots the publisher, which needs the bus name the stack
// injects; no handler here publishes, so nothing reaches it
let busName: string | undefined
beforeAll(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-acme-bus'
})
afterAll(() => {
	if (busName === undefined) {
		delete process.env.EVENT_BUS_NAME
	} else {
		process.env.EVENT_BUS_NAME = busName
	}
})

const InvoicePaid = defineEvent(
	'billing.invoice_paid',
	z.object({
		amount: z.number(),
		at: z.date(),
		channel: z
			.enum([
				'web',
				'app',
			])
			.default('web'),
		intent: z.enum([
			'event_ticket',
			'subscription',
		]),
		invoice_id: z.string(),
		lines: z.array(
			z.object({
				sku: z.string(),
			}),
		),
		memo: z.string().nullable().optional(),
		note: z.string().nullable(),
		paid: z.boolean(),
		tags: z.array(z.string()),
		voucher: z.string().optional(),
	}),
)

const InvoiceRefunded = defineEvent(
	'billing.invoice_refunded',
	z.object({
		intent: z.enum([
			'event_ticket',
			'subscription',
			'marketplace',
		]),
		invoice_id: z.string(),
		reason: z.string(),
	}),
)

/** A pipe out of an object: its fields are still known to the runtime check. */
const InvoiceVoided = defineEvent(
	'billing.invoice_voided',
	z
		.object({
			intent: z.string(),
		})
		.transform((value) => value),
)

/** No object shape: the runtime cannot list its fields; the type still does. */
const Anything = defineEvent('billing.anything', z.any())

/** An SQS record as the rule delivers it: the bus envelope, published by the API. */
function record(name: string, data: unknown, messageId = 'msg-1') {
	return {
		body: JSON.stringify({
			detail: JSON.parse(encodePayload(data)),
			'detail-type': name,
			id: `eb-${messageId}`,
			source: 'acme',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

function lambdaOf(handlerClass: new (...args: never[]) => unknown) {
	@Module({
		imports: [
			WorkersModule.register({
				project: 'acme',
			}),
		],
		providers: [
			handlerClass,
		],
	})
	class AppModule {}

	return Serverless.create(AppModule)
}

function paid(overrides: Record<string, unknown> = {}) {
	return {
		amount: 100,
		at: new Date('2026-12-14T10:00:00Z'),
		intent: 'event_ticket',
		invoice_id: 'inv-1',
		lines: [],
		note: null,
		paid: true,
		tags: [],
		...overrides,
	}
}

describe('whereDetailPattern', () => {
	it('writes the field under the envelope path — the rule Floci was proven with', () => {
		const pattern = {
			detail: whereDetailPattern({
				intent: [
					'event_ticket',
				],
			}),
			'detail-type': [
				'billing.invoice_paid',
			],
		}

		// scratchpad/poc-floci-filter/run2.sh, minus the key order
		expect(pattern).toEqual(
			JSON.parse(
				'{"detail-type":["billing.invoice_paid"],"detail":{"json":{"data":{"intent":["event_ticket"]}}}}',
			),
		)
		expect(WHERE_DETAIL_PATH).toEqual([
			'json',
			'data',
		])
	})

	it('lists the fields sorted, whatever order they were declared in', () => {
		const pattern = whereDetailPattern(
			Object.fromEntries([
				[
					'voucher',
					{
						exists: false,
					},
				],
				[
					'amount',
					[
						1,
					],
				],
			]) as HandlerWhere,
		) as {
			json: {
				data: Record<string, unknown>
			}
		}

		expect(Object.keys(pattern.json.data)).toEqual([
			'amount',
			'voucher',
		])
	})

	it('spells every operator as EventBridge reads it', () => {
		expect(
			whereDetailPattern({
				amount: {
					'anything-but': [
						0,
						1,
					],
				},
				intent: {
					'anything-but': [
						'subscription',
					],
				},
				note: [
					null,
				],
				paid: {
					exists: true,
				},
				voucher: {
					exists: false,
				},
			}),
		).toEqual({
			json: {
				data: {
					amount: [
						{
							'anything-but': [
								0,
								1,
							],
						},
					],
					intent: [
						{
							'anything-but': [
								'subscription',
							],
						},
					],
					note: [
						null,
					],
					paid: [
						{
							exists: true,
						},
					],
					voucher: [
						{
							exists: false,
						},
					],
				},
			},
		})
	})

	it('copies the values: the pattern never shares the declaration’s arrays', () => {
		const values = [
			'event_ticket',
		] as const
		const where: HandlerWhere = {
			intent: values,
		}
		const pattern = whereDetailPattern(where) as {
			json: {
				data: {
					intent: unknown[]
				}
			}
		}

		expect(pattern.json.data.intent).not.toBe(values)
	})
})

describe('matchesWhere', () => {
	// Every row was checked against Floci's test-event-pattern on 2026-12-14,
	// the payload encoded by encodePayload as the publisher sends it: the
	// runtime decides as the rule.
	const cases: [
		string,
		HandlerWhere,
		Record<string, unknown>,
		boolean,
	][] = [
		[
			'equality, the value',
			{
				x: [
					'a',
				],
			},
			{
				x: 'a',
			},
			true,
		],
		[
			'equality, another value',
			{
				x: [
					'a',
				],
			},
			{
				x: 'b',
			},
			false,
		],
		[
			'equality, absent',
			{
				x: [
					'a',
				],
			},
			{},
			false,
		],
		[
			'equality, null is not a string',
			{
				x: [
					'a',
				],
			},
			{
				x: null,
			},
			false,
		],
		[
			'equality, an array holding it',
			{
				x: [
					'a',
				],
			},
			{
				x: [
					'a',
					'b',
				],
			},
			true,
		],
		[
			'equality, an empty array',
			{
				x: [
					'a',
				],
			},
			{
				x: [],
			},
			false,
		],
		[
			'equality on null',
			{
				x: [
					null,
				],
			},
			{
				x: null,
			},
			true,
		],
		[
			'equality on null, absent',
			{
				x: [
					null,
				],
			},
			{},
			false,
		],
		[
			'a number is not its string',
			{
				x: [
					1,
				],
			},
			{
				x: '1',
			},
			false,
		],
		[
			'a number',
			{
				x: [
					1,
				],
			},
			{
				x: 1,
			},
			true,
		],
		[
			'a boolean is not its string',
			{
				x: [
					true,
				],
			},
			{
				x: 'true',
			},
			false,
		],
		[
			'a boolean',
			{
				x: [
					true,
				],
			},
			{
				x: true,
			},
			true,
		],
		[
			'anything-but, another value',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: 'b',
			},
			true,
		],
		[
			'anything-but, the value',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: 'a',
			},
			false,
		],
		[
			'anything-but, absent',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{},
			false,
		],
		[
			'anything-but, null',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: null,
			},
			false,
		],
		[
			'anything-but, a number',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: 1,
			},
			true,
		],
		[
			'anything-but, an array with another',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: [
					'a',
					'b',
				],
			},
			true,
		],
		[
			'anything-but, an array of only it',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: [
					'a',
				],
			},
			false,
		],
		[
			'anything-but, an empty array',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: [],
			},
			false,
		],
		[
			'anything-but numbers, another',
			{
				x: {
					'anything-but': [
						1,
					],
				},
			},
			{
				x: 2,
			},
			true,
		],
		[
			'exists, a value',
			{
				x: {
					exists: true,
				},
			},
			{
				x: 'a',
			},
			true,
		],
		[
			'exists, null',
			{
				x: {
					exists: true,
				},
			},
			{
				x: null,
			},
			true,
		],
		[
			'exists, absent',
			{
				x: {
					exists: true,
				},
			},
			{},
			false,
		],
		[
			'exists, an empty array',
			{
				x: {
					exists: true,
				},
			},
			{
				x: [],
			},
			false,
		],
		[
			'exists, a field set to undefined (superjson writes null)',
			{
				x: {
					exists: true,
				},
			},
			{
				x: undefined,
			},
			true,
		],
		[
			'equality on null, a field set to undefined',
			{
				x: [
					null,
				],
			},
			{
				x: undefined,
			},
			true,
		],
		[
			'anything-but, a field set to undefined',
			{
				x: {
					'anything-but': [
						'a',
					],
				},
			},
			{
				x: undefined,
			},
			false,
		],
		[
			'does not exist, absent',
			{
				x: {
					exists: false,
				},
			},
			{},
			true,
		],
		[
			'does not exist, null',
			{
				x: {
					exists: false,
				},
			},
			{
				x: null,
			},
			false,
		],
		[
			'does not exist, an empty array',
			{
				x: {
					exists: false,
				},
			},
			{
				x: [],
			},
			true,
		],
		[
			'does not exist, a value',
			{
				x: {
					exists: false,
				},
			},
			{
				x: 'a',
			},
			false,
		],
		[
			'every field must match',
			{
				x: [
					'a',
				],
				y: [
					'b',
				],
			},
			{
				x: 'a',
				y: 'c',
			},
			false,
		],
		[
			'every field matches',
			{
				x: [
					'a',
				],
				y: [
					'b',
				],
			},
			{
				x: 'a',
				y: 'b',
			},
			true,
		],
	]

	it.each(cases)('%s', (_label, where, payload, expected) => {
		expect(matchesWhere(where, payload)).toBe(expected)
	})

	it('matches nothing when the payload is no object', () => {
		const where: HandlerWhere = {
			x: {
				exists: false,
			},
		}

		expect(matchesWhere(where, null)).toBe(false)
		expect(matchesWhere(where, 'x')).toBe(false)
		expect(matchesWhere(where, [])).toBe(false)
	})

	it('reads own fields only, never the prototype', () => {
		const payload = Object.create({
			x: 'a',
		})

		expect(
			matchesWhere(
				{
					x: [
						'a',
					],
				},
				payload,
			),
		).toBe(false)
	})
})

describe('checkWhere', () => {
	const at = 'eventbridge-sqs'

	it('returns the filter frozen, its fields sorted', () => {
		const checked = checkWhere(
			at,
			// declared out of order (biome would sort a literal)
			Object.fromEntries([
				[
					'paid',
					[
						true,
					],
				],
				[
					'intent',
					[
						'event_ticket',
					],
				],
			]),
			[
				InvoicePaid,
			],
		)

		expect(Object.keys(checked)).toEqual([
			'intent',
			'paid',
		])
		expect(Object.isFrozen(checked)).toBe(true)
	})

	it.each([
		[
			'no object',
			[
				'intent',
			],
			/is an object of field/,
		],
		[
			'empty',
			{},
			/names at least one field/,
		],
		[
			'an empty list',
			{
				intent: [],
			},
			/empty list matches nothing/,
		],
		[
			'a list with an object',
			{
				intent: [
					{},
				],
			},
			/strings, finite numbers, booleans or null/,
		],
		[
			'a list with NaN',
			{
				amount: [
					Number.NaN,
				],
			},
			/strings, finite numbers, booleans or null/,
		],
		[
			'a bare value',
			{
				intent: 'event_ticket',
			},
			/is a list of values/,
		],
		[
			'two operators',
			{
				intent: {
					'anything-but': [
						'a',
					],
					exists: true,
				},
			},
			/takes one operator/,
		],
		[
			'an unknown operator',
			{
				intent: {
					prefix: 'e',
				},
			},
			/unknown operator 'prefix'/,
		],
		[
			'exists not boolean',
			{
				intent: {
					exists: 'yes',
				},
			},
			/\{ exists \} is true or false/,
		],
		[
			'anything-but not a list',
			{
				intent: {
					'anything-but': 'a',
				},
			},
			/takes a non-empty list/,
		],
		[
			'anything-but empty',
			{
				intent: {
					'anything-but': [],
				},
			},
			/takes a non-empty list/,
		],
		[
			'anything-but mixed',
			{
				intent: {
					'anything-but': [
						'a',
						1,
					],
				},
			},
			/strings only or finite numbers only/,
		],
		[
			'anything-but with null',
			{
				intent: {
					'anything-but': [
						null,
					],
				},
			},
			/strings only or finite numbers only/,
		],
		[
			'a dotted field',
			{
				'a.b': [
					'x',
				],
			},
			/a path or an operator/,
		],
		[
			'an operator field',
			{
				$or: [
					'x',
				],
			},
			/a path or an operator/,
		],
		[
			'a field the schema lacks',
			{
				status: [
					'x',
				],
			},
			/'status' is not in the payload of 'billing.invoice_paid'/,
		],
	])('refuses %s', (_label, where, message) => {
		expect(() =>
			checkWhere(at, where, [
				InvoicePaid,
			]),
		).toThrow(message)
	})

	describe('reads each field off the schema as the wire sees it', () => {
		const Shapes = defineEvent(
			'billing.shapes',
			z.object({
				any: z.any(),
				at: z.date(),
				big: z.bigint(),
				caught: z.string().catch('x'),
				code: z.string().transform(Number),
				deep: z.string().optional().nullable().readonly(),
				defaulted: z
					.enum([
						'a',
						'b',
					])
					.default('a'),
				either: z.union([
					z.string(),
					z.number(),
				]),
				kind: z.literal([
					'a',
					'b',
				]),
				lines: z.array(
					z.object({
						sku: z.string(),
					}),
				),
				maybe: z.union([
					z.string(),
					z.undefined(),
				]),
				meta: z.object({
					x: z.string(),
				}),
				mixed: z.union([
					z.string(),
					z.date(),
				]),
				nested: z.array(z.array(z.string())),
				prefaulted: z.string().prefault('x'),
				slug: z.templateLiteral([
					'a-',
					z.string(),
				]),
				sparse: z.array(z.string().optional()),
				tags: z.array(z.string()),
				voucher: z.string().optional(),
				when: z.literal(undefined),
			}),
		)
		const check = (where: Record<string, unknown>) => () =>
			checkWhere('eventbridge-sqs', where, [
				Shapes,
			])

		it.each([
			[
				'a Date',
				{
					at: [
						'2026-12-14',
					],
				},
				/'at' of 'billing.shapes' is not a scalar/,
			],
			[
				'a bigint',
				{
					big: [
						'1',
					],
				},
				/'big' of 'billing.shapes' is not a scalar/,
			],
			[
				'an object',
				{
					meta: {
						exists: true,
					},
				},
				/'meta' of 'billing.shapes' is not a scalar/,
			],
			[
				'a list of objects',
				{
					lines: {
						exists: true,
					},
				},
				/'lines' of 'billing.shapes' is not a scalar/,
			],
			[
				'any',
				{
					any: [
						'x',
					],
				},
				/'any' of 'billing.shapes' is not a scalar/,
			],
			[
				'a union with a Date',
				{
					mixed: [
						'x',
					],
				},
				/'mixed' of 'billing.shapes' is not a scalar/,
			],
			[
				'a list with optional items',
				{
					sparse: [
						'x',
					],
				},
				/'sparse' of 'billing.shapes' is not a scalar/,
			],
			[
				'a literal of undefined',
				{
					when: {
						exists: false,
					},
				},
				/'when' of 'billing.shapes' is not a scalar/,
			],
			[
				'a default',
				{
					defaulted: [
						'a',
					],
				},
				/'defaulted' of 'billing.shapes' has a default/,
			],
			[
				'a prefault',
				{
					prefaulted: [
						'x',
					],
				},
				/'prefaulted' of 'billing.shapes' has a default/,
			],
			[
				'a catch',
				{
					caught: [
						'x',
					],
				},
				/'caught' of 'billing.shapes' has a default/,
			],
			[
				'exists on an optional field',
				{
					voucher: {
						exists: false,
					},
				},
				/'voucher' of 'billing.shapes' is optional — .*\{ exists \}/,
			],
			[
				'exists true on an optional field',
				{
					voucher: {
						exists: true,
					},
				},
				/is optional/,
			],
			[
				'exists on a union with undefined',
				{
					maybe: {
						exists: true,
					},
				},
				/'maybe' of 'billing.shapes' is optional/,
			],
			[
				'null on an optional nullable field',
				{
					deep: [
						null,
					],
				},
				/'deep' of 'billing.shapes' is optional — .*\[null\]/,
			],
		])('refuses %s', (_label, where, message) => {
			expect(check(where)).toThrow(message)
		})

		it.each([
			[
				'an enum',
				{
					kind: [
						'a',
					],
				},
			],
			[
				'a template literal',
				{
					slug: [
						'a-x',
					],
				},
			],
			[
				'a pipe, by its input',
				{
					code: [
						'1',
					],
				},
			],
			[
				'a union of scalars',
				{
					either: {
						'anything-but': [
							'x',
						],
					},
				},
			],
			[
				'a list of scalars',
				{
					tags: [
						'vip',
					],
				},
			],
			[
				'a list of lists of scalars',
				{
					nested: [
						'x',
					],
				},
			],
			[
				'a value on an optional field',
				{
					voucher: [
						'V1',
					],
				},
			],
			[
				'anything-but on an optional field',
				{
					voucher: {
						'anything-but': [
							'V1',
						],
					},
				},
			],
			[
				'a value on an optional nullable field',
				{
					deep: [
						'x',
					],
				},
			],
			[
				'a value on a union with undefined',
				{
					maybe: [
						'x',
					],
				},
			],
		])('accepts %s', (_label, where) => {
			expect(check(where)).not.toThrow()
		})

		it('refuses a field defaulted in one of several events', () => {
			const Plain = defineEvent(
				'billing.plain',
				z.object({
					defaulted: z.enum([
						'a',
						'b',
					]),
				}),
			)

			expect(() =>
				checkWhere(
					'eventbridge-sqs',
					{
						defaulted: [
							'a',
						],
					},
					[
						Plain,
						Shapes,
					],
				),
			).toThrow(/'defaulted' of 'billing.shapes' has a default/)
		})
	})

	it('refuses a field one of several events lacks, naming that event', () => {
		expect(() =>
			checkWhere(
				at,
				{
					paid: [
						true,
					],
				},
				[
					InvoicePaid,
					InvoiceRefunded,
				],
			),
		).toThrow(/'paid' is not in the payload of 'billing.invoice_refunded'/)
	})

	it('reads the fields of an object behind a transform', () => {
		expect(() =>
			checkWhere(
				at,
				{
					other: [
						'x',
					],
				},
				[
					InvoiceVoided,
				],
			),
		).toThrow(/'other' is not in the payload of 'billing.invoice_voided'/)
		expect(
			checkWhere(
				at,
				{
					intent: [
						'x',
					],
				},
				[
					InvoiceVoided,
				],
			),
		).toEqual({
			intent: [
				'x',
			],
		})
	})

	it('leaves the fields of a schema with no object shape to the type', () => {
		expect(
			checkWhere(
				at,
				{
					anything: [
						'x',
					],
				},
				[
					Anything,
				],
			),
		).toEqual({
			anything: [
				'x',
			],
		})
	})
})

describe('the where type', () => {
	/** What a handler of InvoicePaid may filter on: its input, against its output. */
	type PaidWhere = WhereOf<typeof InvoicePaid>

	it('offers the scalar fields (and lists of scalars), never an object, a Date or a list of objects', () => {
		expectTypeOf<keyof PaidWhere>().toEqualTypeOf<
			| 'amount'
			| 'intent'
			| 'invoice_id'
			| 'memo'
			| 'note'
			| 'paid'
			| 'tags'
			| 'voucher'
		>()
	})

	it('types each value as its field', () => {
		expectTypeOf<
			Extract<PaidWhere['intent'], readonly unknown[]>[number]
		>().toEqualTypeOf<'event_ticket' | 'subscription'>()
		expectTypeOf<
			Extract<PaidWhere['note'], readonly unknown[]>[number]
		>().toEqualTypeOf<string | null>()
	})

	it('offers on several events only the fields all of them have, each value of any of them', () => {
		type Both = WhereOf<typeof InvoicePaid | typeof InvoiceRefunded>

		expectTypeOf<keyof Both>().toEqualTypeOf<'intent' | 'invoice_id'>()
		expectTypeOf<
			Extract<Both['intent'], readonly unknown[]>[number]
		>().toEqualTypeOf<'event_ticket' | 'subscription' | 'marketplace'>()
	})

	it('accepts what the payload allows and refuses the rest at compile time', () => {
		const ok: PaidWhere = {
			amount: {
				'anything-but': [
					0,
				],
			},
			intent: [
				'event_ticket',
			],
			note: [
				null,
			],
			paid: [
				true,
			],
			tags: [
				'vip',
			],
			voucher: {
				'anything-but': [
					'V0',
				],
			},
		}
		expect(ok).toBeDefined()

		const refused: PaidWhere[] = [
			{
				intent: [
					// @ts-expect-error — not a value of the enum
					'refund',
				],
			},
			{
				// @ts-expect-error — not a field of the payload
				status: [
					'x',
				],
			},
			{
				// @ts-expect-error — a Date is no leaf on the wire
				at: [
					'2026-12-14',
				],
			},
			{
				// @ts-expect-error — a list of objects is no leaf either
				lines: {
					exists: true,
				},
			},
			{
				amount: [
					// @ts-expect-error — a number field takes numbers
					'100',
				],
			},
			{
				// @ts-expect-error — an empty list matches nothing
				intent: [],
			},
			{
				// @ts-expect-error — anything-but takes strings or numbers, not booleans
				paid: {
					'anything-but': [
						true,
					],
				},
			},
		]
		const refusedOptional: PaidWhere[] = [
			{
				// @ts-expect-error — a defaulted field is never offered
				channel: [
					'web',
				],
			},
			{
				voucher: {
					// @ts-expect-error — exists on an optional field
					exists: false,
				},
			},
			{
				memo: [
					// @ts-expect-error — null on an optional field
					null,
				],
			},
		]
		expect(refused).toHaveLength(7)
		expect(refusedOptional).toHaveLength(3)
	})
})

describe("@Handler('eventbridge-sqs', { event, where })", () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	afterEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
		vi.restoreAllMocks()
	})

	it('keeps the checked filter in the metadata', () => {
		@Handler('eventbridge-sqs', {
			event: InvoicePaid,
			where: {
				intent: [
					'event_ticket',
				],
			},
		})
		class SettleTicketHandler {
			async execute() {}
		}

		expect(
			handlerMetadataRegistry.get(SettleTicketHandler as never)?.where,
		).toEqual({
			intent: [
				'event_ticket',
			],
		})
	})

	it('keeps no where when the handler declares none — nothing changes for it', () => {
		@Handler('eventbridge', {
			event: InvoicePaid,
		})
		class AnyInvoiceHandler {
			async execute() {}
		}

		expect(
			handlerMetadataRegistry.get(AnyInvoiceHandler as never),
		).not.toHaveProperty('where')
	})

	it('types the field against the event at compile time', () => {
		expect(() => {
			@Handler('eventbridge-sqs', {
				event: InvoicePaid,
				where: {
					intent: [
						// @ts-expect-error — 'refund' is no intent of InvoicePaid
						'refund',
					],
				},
			})
			class WrongValueHandler {
				async execute() {}
			}
			return WrongValueHandler
		}).not.toThrow()

		expect(() => {
			@Handler('eventbridge-sqs', {
				event: InvoicePaid,
				where: {
					// @ts-expect-error — InvoicePaid has no 'status'
					status: [
						'paid',
					],
				},
			})
			class WrongFieldHandler {
				async execute() {}
			}
			return WrongFieldHandler
		}).toThrow(/'status' is not in the payload of 'billing.invoice_paid'/)
	})

	it('takes, on several events, a field all of them have — and refuses at compile time one they do not share', () => {
		@Handler('eventbridge-sqs', {
			events: [
				InvoicePaid,
				InvoiceRefunded,
			],
			where: {
				intent: [
					'marketplace',
				],
			},
		})
		class MarketplaceHandler {
			async execute(
				event: ReceivedEvent<typeof InvoicePaid | typeof InvoiceRefunded>,
			) {
				expectTypeOf(event.name).toEqualTypeOf<
					'billing.invoice_paid' | 'billing.invoice_refunded'
				>()
			}
		}

		expect(
			handlerMetadataRegistry.get(MarketplaceHandler as never)?.where,
		).toEqual({
			intent: [
				'marketplace',
			],
		})

		expect(() => {
			@Handler('eventbridge-sqs', {
				// @ts-expect-error — InvoiceRefunded has no 'paid': no overload takes this where
				events: [
					InvoicePaid,
					InvoiceRefunded,
				],
				where: {
					paid: [
						true,
					],
				},
			})
			class NotSharedHandler {
				async execute() {}
			}
			return NotSharedHandler
		}).toThrow(/'paid' is not in the payload of 'billing.invoice_refunded'/)
	})

	it('refuses a where without an event contract to check it against', () => {
		expect(() =>
			Handler('eventbridge-sqs', {
				// @ts-expect-error — an all-events handler has no schema to filter on
				allEvents: true,
				where: {
					intent: [
						'x',
					],
				},
			}),
		).toThrow(/takes no \{ where \}/)

		expect(() =>
			Handler(
				's3',
				{
					where: {
						x: [
							'y',
						],
					},
				} as never,
				{
					trigger: {
						path: 'a/',
					},
				},
			),
		).toThrow(/takes no \{ where \}/)
	})

	it('refuses a malformed where at declaration, before any deploy', () => {
		expect(() =>
			Handler('eventbridge-sqs', {
				event: InvoicePaid,
				where: {
					intent: [] as never,
				},
			}),
		).toThrow(/empty list matches nothing/)
	})
})

describe('a record that does not match the where', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	afterEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
		vi.restoreAllMocks()
	})

	it('is skipped with a warning, not handled and not failed; the matching one runs', async () => {
		const received: unknown[] = []
		const warn = vi.spyOn(LoggerService.prototype, 'warn')

		@Handler('eventbridge-sqs', {
			event: InvoicePaid,
			where: {
				intent: [
					'event_ticket',
				],
			},
		})
		class SettleTicketHandler {
			async execute(event: z.output<typeof InvoicePaid.schema>) {
				received.push(event.invoice_id)
			}
		}

		const result = await lambdaOf(SettleTicketHandler)(
			{
				Records: [
					record(
						'billing.invoice_paid',
						paid({
							intent: 'subscription',
							invoice_id: 'inv-sub',
						}),
						'msg-1',
					),
					record(
						'billing.invoice_paid',
						paid({
							invoice_id: 'inv-ticket',
						}),
						'msg-2',
					),
				],
			},
			{},
		)

		expect(received).toEqual([
			'inv-ticket',
		])
		// no failed record: the queue gets no batchItemFailures to retry
		expect(result).toBeUndefined()
		expect(warn).toHaveBeenCalledWith(
			'Record does not match the handler filter — skipped',
			expect.objectContaining({
				event: 'billing.invoice_paid',
				handler: 'SettleTicketHandler',
				metric: 'nestjs_events.where_skipped',
				record_id: 'msg-1',
				where: {
					intent: [
						'event_ticket',
					],
				},
			}),
		)
	})

	it('is checked before the schema: a non-matching record that would fail it is skipped, not failed', async () => {
		const received: unknown[] = []

		@Handler('eventbridge-sqs', {
			event: InvoicePaid,
			where: {
				intent: [
					'event_ticket',
				],
			},
		})
		class SettleTicketHandler {
			async execute(event: z.output<typeof InvoicePaid.schema>) {
				received.push(event)
			}
		}

		const result = await lambdaOf(SettleTicketHandler)(
			{
				Records: [
					record('billing.invoice_paid', {
						intent: 'subscription',
					}),
				],
			},
			{},
		)

		expect(received).toEqual([])
		// no failed record: the queue gets no batchItemFailures to retry
		expect(result).toBeUndefined()
	})

	it('applies to every event of a multi-event handler', async () => {
		const received: string[] = []

		@Handler('eventbridge-sqs', {
			events: [
				InvoicePaid,
				InvoiceRefunded,
			],
			where: {
				intent: {
					'anything-but': [
						'subscription',
					],
				},
			},
		})
		class TicketOrMarketplaceHandler {
			async execute(
				event: ReceivedEvent<typeof InvoicePaid | typeof InvoiceRefunded>,
			) {
				received.push(`${event.name}:${event.data.invoice_id}`)
			}
		}

		await lambdaOf(TicketOrMarketplaceHandler)(
			{
				Records: [
					record(
						'billing.invoice_refunded',
						{
							intent: 'subscription',
							invoice_id: 'r-sub',
							reason: 'x',
						},
						'msg-1',
					),
					record(
						'billing.invoice_refunded',
						{
							intent: 'marketplace',
							invoice_id: 'r-mkt',
							reason: 'x',
						},
						'msg-2',
					),
					record(
						'billing.invoice_paid',
						paid({
							intent: 'subscription',
							invoice_id: 'p-sub',
						}),
						'msg-3',
					),
					record(
						'billing.invoice_paid',
						paid({
							invoice_id: 'p-ticket',
						}),
						'msg-4',
					),
				],
			},
			{},
		)

		expect(received).toEqual([
			'billing.invoice_refunded:r-mkt',
			'billing.invoice_paid:p-ticket',
		])
	})

	it('changes nothing for a handler without where', async () => {
		const received: string[] = []

		@Handler('eventbridge-sqs', {
			event: InvoicePaid,
		})
		class AnyInvoiceHandler {
			async execute(event: z.output<typeof InvoicePaid.schema>) {
				received.push(event.intent)
			}
		}

		await lambdaOf(AnyInvoiceHandler)(
			{
				Records: [
					record(
						'billing.invoice_paid',
						paid({
							intent: 'subscription',
						}),
						'msg-1',
					),
					record('billing.invoice_paid', paid(), 'msg-2'),
				],
			},
			{},
		)

		expect(received).toEqual([
			'subscription',
			'event_ticket',
		])
	})
})
