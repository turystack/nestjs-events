import 'reflect-metadata'

import { beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'

import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import { planInfra } from '@/infra/infra.plan.js'
import { renderGenerated } from '@/infra/infra.render.js'
import { eventFor } from '@/testing/testing.invoker.js'
import { AwsServerlessAdapter } from '@/workers/aws/aws.adapter.js'
import {
	Handler,
	type HandlerConstructor,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { canonicalSource } from '@/workers/workers.source.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'
import { getHandlerMetadata } from '@/workers/workers.utils.js'

const OrderCreated = {
	name: 'order.created',
	schema: z.object({
		orderId: z.string(),
	}),
} as const

const LEGACY = [
	[
		'DYNAMODB-STREAM',
		'dynamodb-stream',
	],
	[
		'EVENTBRIDGE',
		'eventbridge',
	],
	[
		'EVENTBRIDGE-SQS',
		'eventbridge-sqs',
	],
	[
		'S3',
		's3',
	],
	[
		'SCHEDULE',
		'schedule',
	],
] as const

const metadataOf = (target: unknown) =>
	getHandlerMetadata(target as HandlerConstructor)

beforeEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

describe('canonicalSource', () => {
	it.each(LEGACY)('reads the deprecated %s as %s', (legacy, lowercase) => {
		expect(canonicalSource(legacy)).toBe(lowercase)
	})

	it.each(LEGACY.map(([, lowercase]) => lowercase))(
		'keeps the lowercase %s as it is',
		(lowercase) => {
			expect(canonicalSource(lowercase)).toBe(lowercase)
		},
	)

	it('leaves a custom adapter source in its own spelling', () => {
		expect(canonicalSource('SQS')).toBe('SQS')
		expect(canonicalSource('Kafka-Topic')).toBe('Kafka-Topic')
		expect(canonicalSource('toString')).toBe('toString')
	})
})

describe('a deprecated uppercase @Handler source', () => {
	it('is stored as its lowercase twin', () => {
		@Handler('EVENTBRIDGE-SQS', {
			event: OrderCreated,
		})
		class Queued {
			async execute() {}
		}

		@Handler('SCHEDULE', undefined, {
			trigger: {
				schedule: 'rate(1 hour)',
			},
		})
		class Nightly {
			async execute() {}
		}

		expect(metadataOf(Queued)?.source).toBe('eventbridge-sqs')
		expect(metadataOf(Nightly)?.source).toBe('schedule')
	})

	it('keeps the rules of its source: an uppercase bus source still needs { event }', () => {
		expect(() => Handler('EVENTBRIDGE', {} as never)).toThrow(
			"@Handler('EVENTBRIDGE') needs { event }, { events } or { allEvents: true } — an event defined with defineEvent is the contract between publisher and consumer",
		)
	})

	it('keeps the rules of its source: an uppercase stream source still needs { table }', () => {
		expect(() => Handler('DYNAMODB-STREAM', {} as never)).toThrow(
			"@Handler('DYNAMODB-STREAM') needs { table }",
		)
	})
})

describe('the infrastructure of a deprecated uppercase source', () => {
	const config = {
		bucket: 'files',
		project: 'acme',
	}

	const handlers = (
		spell: (lowercase: string) => string,
	): DiscoveredHandler[] =>
		(
			[
				{
					event: 'order.created',
					infra: {
						queue: {
							maxReceive: 4,
						},
					},
					source: 'eventbridge-sqs',
				},
				{
					event: 'order.created',
					source: 'eventbridge',
				},
				{
					infra: {
						trigger: {
							schedule: 'cron(0 3 * * ? *)',
						},
					},
					source: 'schedule',
				},
				{
					infra: {
						trigger: {
							path: 'avatars/',
						},
					},
					source: 's3',
				},
				{
					source: 'dynamodb-stream',
					table: {
						attributes: {},
						key: {
							partition: 'id',
						},
						name: 'order',
					},
				},
			] as HandlerMetadata[]
		).map((metadata, index) => ({
			className: `Handler${index}`,
			file: `dist/domains/order/handler${index}.handler.js`,
			metadata: {
				...metadata,
				// what a registry filled by an older copy of the package holds
				source: spell(metadata.source) as HandlerMetadata['source'],
			},
		}))

	const planOf = (spell: (lowercase: string) => string) =>
		planInfra({
			config,
			domainCodes: {
				order: 'ord',
			},
			envKeys: [
				'DATABASE_URL',
			],
			handlers: handlers(spell),
		})

	it('plans and renders exactly what the lowercase one does', () => {
		const lowercase = planOf((source) => source)
		const uppercase = planOf((source) => source.toUpperCase())

		expect(uppercase).toEqual(lowercase)
		expect(renderGenerated(uppercase)).toBe(renderGenerated(lowercase))
		expect(lowercase.handlers.map((handler) => handler.kind)).toEqual([
			'eventbridge-sqs',
			'eventbridge',
			'schedule',
			's3',
			'dynamodb-stream',
		])
	})
})

describe('the runtime of a deprecated uppercase source', () => {
	it('reports partial failures for an uppercase queue source', () => {
		const adapter = new AwsServerlessAdapter()

		expect(
			adapter.formatResponse('EVENTBRIDGE-SQS', [
				'message-1',
			]),
		).toEqual(
			adapter.formatResponse('eventbridge-sqs', [
				'message-1',
			]),
		)
		expect(
			adapter.formatResponse('eventbridge-sqs', [
				'message-1',
			]),
		).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'message-1',
				},
			],
		})
	})

	it('sends an uppercase testing declaration the event its lowercase twin gets', () => {
		const declared = (source: 'EVENTBRIDGE-SQS' | 'eventbridge-sqs') =>
			eventFor(
				'order.reserve',
				{
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source,
				},
				{
					payload: {
						orderId: 'o-1',
					},
				},
			) as {
				Records: {
					body: string
					eventSource: string
				}[]
			}

		const uppercase = declared('EVENTBRIDGE-SQS')
		const lowercase = declared('eventbridge-sqs')

		expect(uppercase.Records).toHaveLength(1)
		expect(uppercase.Records[0].eventSource).toBe(
			lowercase.Records[0].eventSource,
		)
		expect(JSON.parse(uppercase.Records[0].body)['detail-type']).toBe(
			'order.created',
		)
	})

	it('refuses scope on an uppercase non-schedule declaration, naming the lowercase source', () => {
		expect(() =>
			eventFor(
				'order.reserve',
				{
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source: 'EVENTBRIDGE-SQS',
				},
				{
					scope: {
						user_ids: [
							'u-1',
						],
					},
				},
			),
		).toThrow(
			'order.reserve: scope applies to a schedule handler only, and ReserveStockHandler is eventbridge-sqs',
		)
	})
})
