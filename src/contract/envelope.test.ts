import superjson from 'superjson'
import { describe, expect, it } from 'vitest'

import {
	decodePayload,
	ENVELOPE_VERSION,
	encodePayload,
	wrapEnvelope,
} from '@/contract/envelope.js'

/**
 * The publisher's half of the contract, reproduced here by hand rather than
 * taken from `encodePayload`: producing the bytes independently means this
 * test fails if either side drifts, which is the whole point — each
 * library was tested against its own assumptions, and nobody asserted that one
 * could read the other.
 */
function onTheWire(data: unknown, correlationId?: string): unknown {
	const envelope = {
		data,
		turystack: {
			...(correlationId && {
				correlation_id: correlationId,
			}),
			version: 2,
		},
	}

	// superjson.stringify then JSON.parse is exactly what the transport does:
	// the publisher writes a string, AWS hands the consumer the parsed object.
	return JSON.parse(superjson.stringify(envelope))
}

describe('decodePayload', () => {
	it('returns what the publisher passed to publish({ data })', () => {
		const decoded = decodePayload(
			onTheWire({
				orderId: 'order-1',
				total: 99.9,
			}),
		)

		expect(decoded.body).toEqual({
			orderId: 'order-1',
			total: 99.9,
		})
	})

	it('keeps the types superjson exists to preserve', () => {
		const decoded = decodePayload(
			onTheWire({
				paidAt: new Date('2026-01-01T00:00:00.000Z'),
				tags: new Set([
					'priority',
				]),
			}),
		)

		const body = decoded.body as {
			paidAt: Date
			tags: Set<string>
		}

		// A plain JSON.parse gives a string here, and the handler silently
		// operates on the wrong type.
		expect(body.paidAt).toBeInstanceOf(Date)
		expect(body.paidAt.toISOString()).toBe('2026-01-01T00:00:00.000Z')
		expect(body.tags).toBeInstanceOf(Set)
		expect(body.tags.has('priority')).toBe(true)
	})

	it('carries the correlation id across the boundary', () => {
		const decoded = decodePayload(
			onTheWire(
				{
					orderId: 'order-1',
				},
				'req-abc',
			),
		)

		expect(decoded.correlationId).toBe('req-abc')
		expect(decoded.body).toEqual({
			orderId: 'order-1',
		})
	})

	it('reports no correlation when the publisher had none', () => {
		const decoded = decodePayload(
			onTheWire({
				orderId: 'order-1',
			}),
		)

		expect(decoded.correlationId).toBeUndefined()
	})

	describe('payloads that never went through the publisher', () => {
		it('passes a plain object through untouched', () => {
			const decoded = decodePayload({
				bucket: 'uploads',
				key: 'a.png',
			})

			expect(decoded.body).toEqual({
				bucket: 'uploads',
				key: 'a.png',
			})
			expect(decoded.correlationId).toBeUndefined()
		})

		it('passes a raw string through untouched', () => {
			expect(decodePayload('not json at all').body).toBe('not json at all')
		})

		it('does not mistake an application field named json for superjson', () => {
			const body = {
				json: {
					nested: true,
				},
				owner: 'me',
			}

			expect(decodePayload(body).body).toEqual(body)
		})

		it('does not mistake an application field named turystack for the envelope', () => {
			const body = {
				turystack: {
					plan: 'pro',
				},
			}

			expect(decodePayload(body).body).toEqual(body)
		})
	})
})

/** What the transport does to a Detail string: AWS hands the consumer the parsed JSON. */
function overTheWire(detail: string): unknown {
	return JSON.parse(detail)
}

describe('encodePayload ⇄ decodePayload', () => {
	it('round-trips Date, Map, Set, bigint and undefined fields', () => {
		const data = {
			amount: BigInt('9007199254740993'),
			at: new Date('2026-10-04T12:00:00.000Z'),
			missing: undefined,
			tags: new Set([
				'a',
				'b',
			]),
			totals: new Map([
				[
					'brl',
					10,
				],
			]),
		}

		expect(decodePayload(overTheWire(encodePayload(data, 'corr-1')))).toEqual({
			body: data,
			correlationId: 'corr-1',
		})
	})

	it('omits the correlation id when there is none', () => {
		const decoded = decodePayload(overTheWire(encodePayload('plain')))

		expect(decoded).toEqual({
			body: 'plain',
		})
		expect(decoded).not.toHaveProperty('correlationId')
	})

	it('keeps a payload with its own turystack and json fields intact', () => {
		const data = {
			json: {
				x: 1,
			},
			meta: 'mine',
			turystack: {
				version: 1,
			},
		}

		expect(decodePayload(overTheWire(encodePayload(data))).body).toEqual(data)
	})

	it('round-trips primitives, null and arrays', () => {
		for (const data of [
			0,
			false,
			null,
			'',
			[
				1,
				new Date(0),
			],
		]) {
			expect(decodePayload(overTheWire(encodePayload(data))).body).toEqual(data)
		}
	})

	it('writes the version 2 envelope', () => {
		expect(ENVELOPE_VERSION).toBe(2)
		expect(wrapEnvelope('x', 'c')).toEqual({
			data: 'x',
			turystack: {
				correlation_id: 'c',
				version: 2,
			},
		})
		expect(wrapEnvelope('x')).toEqual({
			data: 'x',
			turystack: {
				version: 2,
			},
		})
		expect(wrapEnvelope('x', '')).toEqual({
			data: 'x',
			turystack: {
				version: 2,
			},
		})
	})

	it.each([
		1,
		3,
	])(
		'refuses a version %i envelope with an error, never as the body silently unwrapped',
		(version) => {
			const envelope = {
				data: 'x',
				turystack: {
					correlationId: 'req-1',
					version,
				},
			}

			expect(decodePayload(envelope)).toEqual({
				body: envelope,
				error: `turystack envelope version ${version} is not supported: this worker reads version 2 — publish and consume with the same @turystack/nestjs-events`,
			})
		},
	)

	it('reads the version from `version` only: a `v` key is not an envelope', () => {
		const body = {
			data: 'x',
			turystack: {
				v: 2,
			},
		}

		expect(decodePayload(body)).toEqual({
			body,
		})
	})

	it('passes through a payload whose turystack field sits beside other keys', () => {
		const body = {
			data: 'x',
			owner: 'me',
			turystack: {
				version: 1,
			},
		}

		expect(decodePayload(body)).toEqual({
			body,
		})
	})

	it('ignores a non-string correlation id', () => {
		expect(
			decodePayload({
				data: 'x',
				turystack: {
					correlation_id: 42,
					version: 2,
				},
			}),
		).toEqual({
			body: 'x',
		})
	})
})
