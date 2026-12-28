import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'
import { PublisherService } from '@/publisher/publisher.service.js'

const OrderCreated = defineEvent(
	'order.created',
	z.object({
		orderId: z.string(),
	}),
)

const data = {
	orderId: '123',
}

function createAdapter(): PublisherAdapter {
	return {
		publish: vi.fn(async () => {}),
	}
}

describe('PublisherService', () => {
	it('should publish without awaiting the delivery', () => {
		let resolveDelivery = () => {}
		const adapter: PublisherAdapter = {
			publish: vi.fn(
				() =>
					new Promise<void>((resolve) => {
						resolveDelivery = resolve
					}),
			),
		}
		const service = new PublisherService(adapter)

		const result = service.publish(OrderCreated, data)

		expect(result).toBeUndefined()
		expect(adapter.publish).toHaveBeenCalledWith(
			expect.objectContaining({
				correlationId: undefined,
				name: 'order.created',
			}),
		)
		resolveDelivery()
	})

	it('should flush every pending delivery', async () => {
		const delivered: string[] = []
		const adapter: PublisherAdapter = {
			publish: vi.fn(async () => {
				await new Promise((resolve) => {
					setTimeout(resolve, 5)
				})
				delivered.push('done')
			}),
		}
		const service = new PublisherService(adapter)

		service.publish(OrderCreated, data)
		service.publish(OrderCreated, data)
		expect(delivered).toHaveLength(0)

		await service.flush()

		expect(delivered).toHaveLength(2)
	})

	it('should log delivery failures without throwing', async () => {
		const adapter: PublisherAdapter = {
			publish: vi.fn(async () => {
				throw new Error('network down')
			}),
		}
		const service = new PublisherService(adapter)

		expect(() => service.publish(OrderCreated, data)).not.toThrow()

		await expect(service.flush()).resolves.toBeUndefined()
	})

	it('should flush pending deliveries on application shutdown', async () => {
		const delivered: string[] = []
		const adapter: PublisherAdapter = {
			publish: vi.fn(async () => {
				delivered.push('done')
			}),
		}
		const service = new PublisherService(adapter)

		service.publish(OrderCreated, data)
		await service.onApplicationShutdown()

		expect(delivered).toHaveLength(1)
	})

	it('should resolve flush immediately when nothing is pending', async () => {
		const adapter: PublisherAdapter = {
			publish: vi.fn(async () => {}),
		}
		const service = new PublisherService(adapter)

		await expect(service.flush()).resolves.toBeUndefined()
	})

	describe('validation', () => {
		const Paid = defineEvent(
			'order.paid',
			z.object({
				currency: z.string().default('BRL'),
				total: z.string().transform(Number),
			}),
		)

		it('throws on invalid data and sends nothing', () => {
			const adapter = createAdapter()
			const service = new PublisherService(adapter)

			expect(() =>
				service.publish(OrderCreated, {
					orderId: 123,
				} as never),
			).toThrow(z.ZodError)

			// The throw happens before the transport is called.
			expect(adapter.publish).not.toHaveBeenCalled()
		})

		it('sends the original input, not the parsed output', () => {
			const adapter = createAdapter()
			const service = new PublisherService(adapter)

			service.publish(Paid, {
				total: '99.9',
			})

			// The consumer parses the same schema on arrival. Had the output gone
			// out, `total` would arrive as 99.9 and `z.string()` would reject it.
			expect(adapter.publish).toHaveBeenCalledWith({
				correlationId: undefined,
				data: {
					total: '99.9',
				},
				name: 'order.paid',
				publishedAt: expect.any(String),
			})
		})

		it('sends input the consumer can parse once, for transforms that are not idempotent', () => {
			const schemas = [
				z.object({
					total: z.string().transform(Number),
				}),
				z.object({
					total: z.string().pipe(z.coerce.number()),
				}),
				z
					.strictObject({
						total: z.string(),
					})
					.transform((value) => ({
						...value,
						added: true,
					})),
			]

			for (const schema of schemas) {
				const adapter = createAdapter()
				const event = defineEvent('order.totalled', schema)
				const input = {
					total: '7',
				}

				new PublisherService(adapter).publish(event, input)

				const [[sent]] = vi.mocked(adapter.publish).mock.calls
				expect(sent.data).toEqual(input)
				// What the consumer does on arrival — must succeed exactly once.
				expect(() => schema.parse(sent.data)).not.toThrow()
			}
		})

		it('accepts only a defined event, typed by its schema input', () => {
			const service = new PublisherService(createAdapter())

			// Compile-time contract, checked by `pnpm typecheck`: an unused
			// `@ts-expect-error` fails it. The runtime throws are incidental.
			expect(() =>
				// @ts-expect-error — publish takes a defined event, never a string name
				service.publish({
					data,
					name: 'order.created',
				}),
			).toThrow()
			expect(() =>
				service.publish(OrderCreated, {
					// @ts-expect-error — `orderId` is a string in the schema
					orderId: 1,
				}),
			).toThrow(z.ZodError)
		})
	})
})
