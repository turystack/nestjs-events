import { describe, expect, it } from 'vitest'

import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import { InfraError } from '@/infra/infra.errors.js'
import { planInfra, STREAM_DEFAULTS } from '@/infra/infra.plan.js'
import type { StreamTable } from '@/workers/stream/stream.types.js'

function table(name: string): StreamTable {
	return {
		attributes: {
			id: {
				__optional: false,
				__type: 'string',
			},
		},
		key: {
			partition: 'id',
		},
		name,
	}
}

function streamed(
	className: string,
	tableName = 'order',
	infra?: unknown,
): DiscoveredHandler {
	return {
		className,
		file: `dist/domains/order/${className.toLowerCase()}.handler.js`,
		metadata: {
			infra: infra as never,
			source: 'dynamodb-stream',
			table: table(tableName),
		},
	}
}

function plan(...handlers: DiscoveredHandler[]) {
	return planInfra({
		config: {
			project: 'acme',
		},
		domainCodes: {
			order: 'ord',
		},
		envKeys: [],
		handlers,
	})
}

function problems(...handlers: DiscoveredHandler[]): string[] {
	try {
		plan(...handlers)
	} catch (error) {
		expect(error).toBeInstanceOf(InfraError)
		return (error as InfraError).details
	}
	throw new Error('expected planInfra to throw')
}

describe('planInfra — dynamodb-stream', () => {
	it('plans the stream key, all three changes and the defaults', () => {
		expect(plan(streamed('IndexOrder')).handlers).toEqual([
			{
				batchSize: 100,
				changes: [
					'created',
					'updated',
					'deleted',
				],
				domain: 'ord',
				function: {
					architecture: 'arm64',
					handler: 'dist/domains/order/indexorder.handler.handler',
					memory: '512 MB',
					timeout: '90 seconds',
				},
				id: 'IndexOrder',
				kind: 'dynamodb-stream',
				slug: 'index-order',
				stream: 'STREAM_ORDER',
				table: 'order',
			},
		])
		expect(STREAM_DEFAULTS).toEqual({
			batchSize: 100,
			batchWindowSeconds: 0,
			maxRecordAgeSeconds: 3600,
			maxRetries: 3,
			parallelization: 1,
		})
	})

	it('keeps the given batch size and function, changes in canonical order, deduplicated', () => {
		const [handler] = plan(
			streamed('IndexOrder', 'order_item', {
				batchSize: 500,
				changes: [
					'deleted',
					'created',
					'deleted',
				],
				function: {
					memory: '1 GB',
					timeout: '1 minute',
				},
			}),
		).handlers
		expect(handler).toMatchObject({
			batchSize: 500,
			changes: [
				'created',
				'deleted',
			],
			function: {
				memory: '1 GB',
				timeout: '1 minute',
			},
			stream: 'STREAM_ORDER_ITEM',
			table: 'order_item',
		})
	})

	it.each([
		0,
		10001,
		1.5,
	])('rejects batchSize %s', (batchSize) => {
		expect(
			problems(
				streamed('IndexOrder', 'order', {
					batchSize,
				}),
			),
		).toEqual([
			'IndexOrder (dist/domains/order/indexorder.handler.js): batchSize must be an integer 1–10000',
		])
	})

	it.each([
		[
			[],
		],
		[
			[
				'inserted',
			],
		],
		[
			'created',
		],
	])('rejects changes %j', (changes) => {
		expect(
			problems(
				streamed('IndexOrder', 'order', {
					changes,
				}),
			),
		).toEqual([
			"IndexOrder (dist/domains/order/indexorder.handler.js): changes must hold 'created', 'updated' and/or 'deleted'",
		])
	})

	it.each([
		'',
		'1order',
		'order.v2',
	])('rejects table name %j', (name) => {
		expect(problems(streamed('IndexOrder', name))).toEqual([
			`IndexOrder (dist/domains/order/indexorder.handler.js): table name "${name}" must be letters, digits, _ and -, starting with a letter — it spells the SSM key STREAM_<TABLE>`,
		])
	})

	it('reports a handler with no table in its metadata', () => {
		const handler = streamed('IndexOrder')
		delete handler.metadata.table
		expect(problems(handler)).toEqual([
			'IndexOrder (dist/domains/order/indexorder.handler.js): table name "undefined" must be letters, digits, _ and -, starting with a letter — it spells the SSM key STREAM_<TABLE>',
		])
	})

	it('accepts two consumers of one stream', () => {
		expect(
			plan(streamed('IndexOrder'), streamed('CountOrder')).handlers.map(
				(handler) => handler.id,
			),
		).toEqual([
			'CountOrder',
			'IndexOrder',
		])
	})

	it('fails a third consumer of one stream and suggests a relay to EventBridge', () => {
		expect(
			problems(
				streamed('IndexOrder'),
				streamed('CountOrder'),
				streamed('AuditOrder'),
				streamed('IndexInvoice', 'invoice'),
			),
		).toEqual([
			'STREAM_ORDER: 3 dynamodb-stream handlers (AuditOrder, CountOrder, IndexOrder) — AWS recommends at most 2 consumers per stream. Keep one relay handler that republishes each change to EventBridge — PublisherService.publish inside IdempotencyService.run(change.sequence, …) — and move the others to eventbridge handlers of that event',
		])
	})

	it('counts two spellings of one table together', () => {
		expect(
			problems(
				streamed('A', 'order_item'),
				streamed('B', 'orderItem'),
				streamed('C', 'order-item'),
			),
		).toEqual([
			'STREAM_ORDER_ITEM: 3 dynamodb-stream handlers (A, B, C) — AWS recommends at most 2 consumers per stream. Keep one relay handler that republishes each change to EventBridge — PublisherService.publish inside IdempotencyService.run(change.sequence, …) — and move the others to eventbridge handlers of that event',
		])
	})
})
