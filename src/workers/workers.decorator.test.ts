import 'reflect-metadata'

import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { HandlerConstructor } from '@/workers/workers.decorator.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import {
	getHandlerMetadata,
	getHandlers,
	isHandler,
} from '@/workers/workers.utils.js'

/** Deploy-only triggers the s3 and schedule sources require. */
const HOURLY = {
	trigger: {
		schedule: 'rate(1 hour)',
	},
} as const
const UPLOADS = {
	trigger: {
		path: 'uploads/',
	},
}

describe('Serverless Decorators', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	describe('@Handler', () => {
		it('should register class in handler registry', () => {
			@Handler('schedule', undefined, HOURLY)
			class TestHandler {
				async execute() {}
			}

			expect(
				handlerRegistry.has(TestHandler as unknown as HandlerConstructor),
			).toBe(true)
		})

		it('should mark class with handler metadata', () => {
			@Handler('schedule', undefined, HOURLY)
			class TestHandler {
				async execute() {}
			}

			expect(isHandler(TestHandler)).toBe(true)
		})

		it('should store source in metadata', () => {
			@Handler('s3', undefined, UPLOADS)
			class TestHandler {
				async execute() {}
			}

			const metadata = getHandlerMetadata(
				TestHandler as unknown as HandlerConstructor,
			)

			expect(metadata?.source).toBe('s3')
		})

		it('should store schema in metadata', () => {
			const schema = z.object({
				id: z.string(),
			})

			@Handler(
				'schedule',
				{
					schema,
				},
				HOURLY,
			)
			class TestHandler {
				async execute(_event: z.infer<typeof schema>) {}
			}

			const metadata = getHandlerMetadata(
				TestHandler as unknown as HandlerConstructor,
			)

			expect(metadata?.schema).toBe(schema)
		})

		it('should support all event sources', () => {
			@Handler('schedule', undefined, HOURLY)
			class QueueHandler {
				async execute() {}
			}

			@Handler('s3', undefined, UPLOADS)
			class TopicHandler {
				async execute() {}
			}

			@Handler('s3', undefined, UPLOADS)
			class BucketHandler {
				async execute() {}
			}

			@Handler('eventbridge', {
				event: {
					name: 'order.created',
					schema: z.object({}),
				},
			})
			class EventHandler {
				async execute() {}
			}

			const handlers = getHandlers()

			expect(handlers).toContain(QueueHandler)
			expect(handlers).toContain(TopicHandler)
			expect(handlers).toContain(BucketHandler)
			expect(handlers).toContain(EventHandler)
		})
	})

	describe('getHandlers', () => {
		it('should return all registered handlers', () => {
			@Handler('schedule', undefined, HOURLY)
			class HandlerA {
				async execute() {}
			}

			@Handler('s3', undefined, UPLOADS)
			class HandlerB {
				async execute() {}
			}

			const handlers = getHandlers()

			expect(handlers).toContain(HandlerA)
			expect(handlers).toContain(HandlerB)
		})
	})

	describe('isHandler', () => {
		it('should return false for non-handler', () => {
			class NotAHandler {}

			expect(isHandler(NotAHandler)).toBe(false)
		})
	})

	describe('schema-typed decorator', () => {
		it('should accept a class typed with z.infer, without implements', () => {
			const schema = z.object({
				orderId: z.string(),
			})

			@Handler(
				'schedule',
				{
					schema,
				},
				HOURLY,
			)
			class TypedHandler {
				async execute(_event: z.infer<typeof schema>) {}
			}

			expect(
				handlerRegistry.has(TypedHandler as unknown as HandlerConstructor),
			).toBe(true)
		})

		it('should reject a class whose execute mismatches the schema (compile-time)', () => {
			const schema = z.object({
				orderId: z.string(),
			})

			// @ts-expect-error execute parameter is incompatible with z.infer<typeof schema>
			@Handler(
				'schedule',
				{
					schema,
				},
				HOURLY,
			)
			class MismatchedHandler {
				async execute(_event: { totallyDifferent: boolean }) {}
			}

			expect(MismatchedHandler).toBeDefined()
		})
	})
})

describe('@Handler deduplication', () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	it('deduplicates by default: no deduplication in the metadata', () => {
		@Handler('schedule', undefined, HOURLY)
		class NightlyHandler {
			async execute() {}
		}

		expect(
			getHandlerMetadata(NightlyHandler as unknown as HandlerConstructor),
		).not.toHaveProperty('deduplication')
	})

	it('keeps the reason a handler turned it off', () => {
		@Handler(
			'schedule',
			{
				deduplication: {
					disabled: 'recomputes absolute totals; a repeat writes the same rows',
				},
			},
			HOURLY,
		)
		class TotalsHandler {
			async execute() {}
		}

		expect(
			getHandlerMetadata(TotalsHandler as unknown as HandlerConstructor)
				?.deduplication,
		).toEqual({
			disabled: 'recomputes absolute totals; a repeat writes the same rows',
		})
	})

	it('refuses to turn it off without a reason', () => {
		expect(() =>
			Handler(
				'eventbridge-sqs',
				{
					deduplication: {
						disabled: ' ',
					},
					event: {
						name: 'x.y_created',
						schema: z.object({}),
					} as never,
				},
				undefined,
			),
		).toThrow(/turns deduplication off only with its reason/)
	})
})
