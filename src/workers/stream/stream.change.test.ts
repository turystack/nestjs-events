import 'reflect-metadata'

import { afterEach, describe, expect, expectTypeOf, it } from 'vitest'

import { toTableChange } from '@/workers/stream/stream.change.js'
import type {
	RowOf,
	StreamTable,
	TableChange,
	TableChangeOf,
	TableRecord,
} from '@/workers/stream/stream.types.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import type { HandlerInfra } from '@/workers/workers.infra.types.js'

/** Same shape `materializeDynamoSchema` returns, attributes with their `optional()`. */
function attribute<T extends StreamTable['attributes'][string]['__type']>(
	type: T,
) {
	return {
		__optional: false as const,
		__type: type,
		optional: () => ({
			__optional: true as const,
			__type: type,
		}),
	}
}

const order = {
	attributes: {
		created_at: attribute('string'),
		items: attribute('list'),
		name: attribute('string'),
		note: attribute('string').optional(),
		order_id: attribute('string'),
		paid: attribute('boolean'),
		payload: attribute('binary').optional(),
		shipping: attribute('map').optional(),
		total: attribute('number'),
	},
	key: {
		partition: 'order_id' as const,
		sort: 'created_at' as const,
	},
	name: 'order',
}

type Order = RowOf<typeof order>

const ROW = {
	created_at: '2026-10-31',
	items: [
		'a',
	],
	name: 'Ada',
	order_id: 'o-1',
	paid: false,
	total: 10,
}

const KEY = {
	created_at: '2026-10-31',
	order_id: 'o-1',
}

function rec(fields: Partial<TableRecord>): TableRecord {
	return {
		at: new Date(0),
		// these fixtures hold plain values: the adapter's decoding is tested apart
		decode: (value) => value,
		expired: false,
		key: KEY,
		sequence: '1',
		type: 'created',
		...fields,
	}
}

afterEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

/**
 * Compile-time cases, never called: what is under test is `tsc --noEmit` —
 * an unused `@ts-expect-error` fails it.
 */
function typeCases() {
	// the decorator infers the change from the table
	Handler('dynamodb-stream', {
		table: order,
	})(
		class {
			execute = async (
				change: TableChange<Order, 'order_id' | 'created_at'>,
			) => {
				if (change.type === 'updated') {
					change.changed.includes('name')
				}
			}
		},
	)

	// a hand-written TableChange<Order> (key optional) is accepted too
	Handler('dynamodb-stream', {
		table: order,
	})(
		class {
			execute = async (_change: TableChange<Order>) => {}
		},
	)

	class Other {
		execute = async (
			_change: TableChange<{
				other: string
			}>,
		) => {}
	}
	const decorate = Handler('dynamodb-stream', {
		table: order,
	})
	// @ts-expect-error execute expects a field the table does not declare
	decorate(Other)

	// @ts-expect-error dynamodb-stream needs { table }
	Handler('dynamodb-stream')

	// @ts-expect-error dynamodb-stream takes { table }, not { schema }
	Handler('dynamodb-stream', {
		schema: undefined,
	})

	Handler(
		'dynamodb-stream',
		{
			table: order,
		},
		{
			batchSize: 50,
			changes: [
				'created',
				'deleted',
			],
			function: {
				memory: '1 GB',
			},
		},
	)

	const unknownChange: HandlerInfra<'dynamodb-stream'> = {
		changes: [
			// @ts-expect-error only created, updated and deleted
			'inserted',
		],
	}

	const noChange: HandlerInfra<'dynamodb-stream'> = {
		// @ts-expect-error at least one change
		changes: [],
	}

	return [
		unknownChange,
		noChange,
	]
}

describe('TableChange types', () => {
	it('RowOf maps declared types, optional attributes optional', () => {
		expectTypeOf<Order>().toEqualTypeOf<
			{
				created_at: string
				items: unknown[]
				name: string
				order_id: string
				paid: boolean
				total: number
			} & {
				note?: string
				payload?: Uint8Array
				shipping?: Record<string, unknown>
			}
		>()
	})

	it('TableChangeOf keys the change by the declared key', () => {
		type Change = TableChangeOf<typeof order>
		expectTypeOf<Change['key']>().toEqualTypeOf<
			Pick<Order, 'order_id' | 'created_at'>
		>()
		expectTypeOf<
			Extract<
				Change,
				{
					type: 'deleted'
				}
			>['reason']
		>().toEqualTypeOf<'expired' | 'removed'>()
		expectTypeOf<
			Extract<
				Change,
				{
					type: 'updated'
				}
			>['changed']
		>().toEqualTypeOf<(keyof Order)[]>()
		expect(typeCases).toBeTypeOf('function')
	})
})

describe('toTableChange', () => {
	it('created: the new image, validated, undeclared attributes dropped', () => {
		expect(
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						extra: 'x',
					},
					key: {
						...KEY,
						extra: 'x',
					},
				}),
			),
		).toEqual({
			after: ROW,
			at: new Date(0),
			key: KEY,
			sequence: '1',
			type: 'created',
		})
	})

	it('updated: both images and the declared fields that changed', () => {
		expect(
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						items: [
							'a',
							'b',
						],
						name: 'Grace',
					},
					before: ROW,
					type: 'updated',
				}),
			),
		).toEqual({
			after: {
				...ROW,
				items: [
					'a',
					'b',
				],
				name: 'Grace',
			},
			at: new Date(0),
			before: ROW,
			changed: [
				'items',
				'name',
			],
			key: KEY,
			sequence: '1',
			type: 'updated',
		})
	})

	it('updated with no declared field changed (only metadata) → null', () => {
		expect(
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						items: [
							'a',
						],
						shipping: {
							city: 'Rio',
							zip: [
								1,
							],
						},
						updated_by: 'job',
					},
					before: {
						...ROW,
						shipping: {
							city: 'Rio',
							zip: [
								1,
							],
						},
						updated_by: 'app',
					},
					type: 'updated',
				}),
			),
		).toBeNull()
	})

	it('compares binary, sets, maps and an added optional field by value', () => {
		const change = toTableChange(
			order,
			rec({
				after: {
					...ROW,
					note: 'hi',
					payload: new Uint8Array([
						1,
						3,
					]),
					shipping: {
						city: 'Rio',
						tags: new Set([
							'b',
						]),
					},
				},
				before: {
					...ROW,
					payload: new Uint8Array([
						1,
						2,
					]),
					shipping: {
						city: 'Rio',
						tags: new Set([
							'a',
						]),
					},
				},
				type: 'updated',
			}),
		)
		expect(change?.type === 'updated' && change.changed).toEqual([
			'note',
			'payload',
			'shipping',
		])

		const same = toTableChange(
			order,
			rec({
				after: {
					...ROW,
					payload: new Uint8Array([
						1,
					]),
					shipping: {
						tags: new Set([
							'a',
						]),
					},
				},
				before: {
					...ROW,
					payload: new Uint8Array([
						1,
					]),
					shipping: {
						tags: new Set([
							'a',
						]),
					},
				},
				type: 'updated',
			}),
		)
		expect(same).toBeNull()
	})

	it('deleted by the app → reason removed', () => {
		expect(
			toTableChange(
				order,
				rec({
					before: ROW,
					type: 'deleted',
				}),
			),
		).toEqual({
			at: new Date(0),
			before: ROW,
			key: KEY,
			reason: 'removed',
			sequence: '1',
			type: 'deleted',
		})
	})

	it('deleted by TTL → reason expired', () => {
		expect(
			toTableChange(
				order,
				rec({
					before: ROW,
					expired: true,
					type: 'deleted',
				}),
			),
		).toMatchObject({
			reason: 'expired',
		})
	})

	it('NULL in an optional attribute reads as absent', () => {
		const change = toTableChange(
			order,
			rec({
				after: {
					...ROW,
					note: null,
				},
			}),
		)
		expect(change?.type === 'created' && change.after).toEqual(ROW)
	})

	it('throws, naming every problem, when an image does not match the table', () => {
		expect(() =>
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						items: new Set([
							'a',
						]),
						name: undefined,
						note: 5,
						paid: 'no',
						payload: 'AQ==',
						shipping: [],
						total: '10',
					},
				}),
			),
		).toThrow(
			'table "order" after does not match its declaration: "items" must be list, got set; "name" is missing; "note" must be string, got number; "paid" must be boolean, got string; "payload" must be binary, got string; "shipping" must be map, got list; "total" must be number, got string',
		)
		expect(() =>
			toTableChange(
				order,
				rec({
					before: {
						...ROW,
						shipping: new Uint8Array(),
						total: null,
					},
					type: 'deleted',
				}),
			),
		).toThrow(
			'table "order" before does not match its declaration: "shipping" must be map, got binary; "total" is missing',
		)
	})

	it('throws when the stream lacks an image — not NEW_AND_OLD_IMAGES', () => {
		expect(() => toTableChange(order, rec({}))).toThrow(
			'table "order" stream record has no NewImage — the stream must be NEW_AND_OLD_IMAGES',
		)
		expect(() =>
			toTableChange(
				order,
				rec({
					after: ROW,
					type: 'updated',
				}),
			),
		).toThrow('has no OldImage')
	})

	it('decodes only declared attributes and the key, naming a declared one that fails', () => {
		const decoded: unknown[] = []
		const decode = (value: unknown) => {
			if (value === 'boom') {
				throw new Error('cannot decode')
			}
			decoded.push(value)
			return value
		}
		expect(
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						undeclared: 'boom',
					},
					decode,
				}),
			)?.type,
		).toBe('created')
		expect(decoded).not.toContain('boom')
		expect(() =>
			toTableChange(
				order,
				rec({
					after: {
						...ROW,
						total: 'boom',
					},
					decode,
				}),
			),
		).toThrow(
			'table "order" after does not match its declaration: "total": cannot decode',
		)
		expect(() =>
			toTableChange(
				order,
				rec({
					after: ROW,
					decode,
					key: {
						...KEY,
						order_id: 'boom',
					},
				}),
			),
		).toThrow('table "order" key attribute "order_id": cannot decode')
	})

	it('throws when the record lacks a key attribute', () => {
		expect(() =>
			toTableChange(
				order,
				rec({
					after: ROW,
					key: {
						order_id: 'o-1',
					},
				}),
			),
		).toThrow(
			'table "order" stream record has no key attribute "created_at" — is this the table\'s stream?',
		)
	})

	it('keys a table without sort key by its partition only', () => {
		const item = {
			...order,
			key: {
				partition: 'order_id',
			},
		}
		const change = toTableChange(
			item,
			rec({
				after: ROW,
			}),
		)
		expect(change?.key).toEqual({
			order_id: 'o-1',
		})
	})
})

describe('@Handler(dynamodb-stream)', () => {
	it('stores the table in the metadata', () => {
		class IndexOrder {
			execute = async () => {}
		}
		Handler('dynamodb-stream', {
			table: order,
		})(IndexOrder)
		expect(handlerMetadataRegistry.get(IndexOrder as never)).toMatchObject({
			source: 'dynamodb-stream',
			table: order,
		})
	})

	it.each([
		undefined,
		{},
		{
			table: {},
		},
		{
			table: {
				attributes: {},
				key: {
					partition: 'id',
				},
				name: '',
			},
		},
		{
			table: {
				attributes: null,
				key: {
					partition: 'id',
				},
				name: 'order',
			},
		},
		{
			table: {
				attributes: {},
				key: {},
				name: 'order',
			},
		},
	])('throws without a table definition: %j', (options) => {
		expect(() => Handler('dynamodb-stream', options as never)).toThrow(
			"@Handler('dynamodb-stream') needs { table }",
		)
	})
})
