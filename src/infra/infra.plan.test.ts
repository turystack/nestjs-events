import { describe, expect, it } from 'vitest'

import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import { InfraError } from '@/infra/infra.errors.js'
import { durationSeconds, planInfra, sstHandlerOf } from '@/infra/infra.plan.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'

function entry(
	className: string,
	metadata: HandlerMetadata,
	file = `dist/domains/order/${className.toLowerCase()}.handler.js`,
): DiscoveredHandler {
	return {
		className,
		file,
		metadata,
	}
}

function bus(className: string, infra?: unknown): DiscoveredHandler {
	return entry(className, {
		event: 'order.created',
		infra: infra as never,
		source: 'eventbridge',
	})
}

function queued(className: string, infra?: unknown): DiscoveredHandler {
	return entry(className, {
		event: 'order.created',
		infra: infra as never,
		source: 'eventbridge-sqs',
	})
}

function scheduled(className: string, infra?: unknown): DiscoveredHandler {
	return entry(className, {
		infra: infra as never,
		source: 'schedule',
	})
}

const CONFIG = {
	bucket: 'files',
	project: 'acme',
}

/** The root `package.json`'s `turystack.domainCodes` of these tests. */
const DOMAIN_CODES = {
	order: 'ord',
}

function plan(...handlers: DiscoveredHandler[]) {
	return planInfra({
		config: CONFIG,
		domainCodes: DOMAIN_CODES,
		envKeys: [
			'DATABASE_URL',
		],
		handlers,
	})
}

/** The `details` of the InfraError thrown by planning these handlers. */
function problems(...handlers: DiscoveredHandler[]): string[] {
	try {
		plan(...handlers)
	} catch (error) {
		expect(error).toBeInstanceOf(InfraError)
		expect((error as InfraError).message).toBe(
			'Invalid @Handler infrastructure',
		)
		return (error as InfraError).details
	}
	throw new Error('planInfra did not throw')
}

describe('durationSeconds', () => {
	it('converts every SST unit', () => {
		expect(durationSeconds('1 second')).toBe(1)
		expect(durationSeconds('30 seconds')).toBe(30)
		expect(durationSeconds('1 minute')).toBe(60)
		expect(durationSeconds('2.5 minutes')).toBe(150)
		expect(durationSeconds('1 hour')).toBe(3600)
		expect(durationSeconds('12 hours')).toBe(43200)
	})

	it('is NaN for anything that does not parse', () => {
		expect(durationSeconds('30s')).toBeNaN()
		expect(durationSeconds('-1 seconds')).toBeNaN()
		expect(durationSeconds('1 day')).toBeNaN()
		expect(durationSeconds('')).toBeNaN()
	})
})

describe('sstHandlerOf', () => {
	it('drops .js and appends the export name', () => {
		expect(sstHandlerOf('dist/orders/reserve.handler.js')).toBe(
			'dist/orders/reserve.handler.handler',
		)
	})
})

describe('planInfra', () => {
	describe('defaults', () => {
		it('applies the function defaults', () => {
			const [handler] = plan(bus('OrderHandler')).handlers

			expect(handler.function).toEqual({
				architecture: 'arm64',
				handler: 'dist/domains/order/orderhandler.handler.handler',
				memory: '512 MB',
				timeout: '90 seconds',
			})
		})

		it('keeps explicit function settings', () => {
			const [handler] = plan(
				bus('OrderHandler', {
					function: {
						architecture: 'x86_64',
						concurrency: {
							provisioned: 1,
							reserved: 2,
						},
						memory: '1 GB',
						timeout: '15 minutes',
					},
				}),
			).handlers

			expect(handler.function).toEqual({
				architecture: 'x86_64',
				concurrency: {
					provisioned: 1,
					reserved: 2,
				},
				handler: 'dist/domains/order/orderhandler.handler.handler',
				memory: '1 GB',
				timeout: '15 minutes',
			})
		})

		it('applies the queue defaults: batch 10, 3 receives, visibility 6x timeout', () => {
			const [handler] = plan(queued('ReserveStock', {})).handlers

			expect(handler).toEqual({
				domain: 'ord',
				function: {
					architecture: 'arm64',
					handler: 'dist/domains/order/reservestock.handler.handler',
					memory: '512 MB',
					timeout: '90 seconds',
				},
				id: 'ReserveStock',
				kind: 'eventbridge-sqs',
				pattern: {
					detailType: [
						'order.created',
					],
				},
				queue: {
					batchSize: 10,
					maxReceive: 3,
					visibilityTimeout: '540 seconds',
				},
				slug: 'reserve-stock',
			})
		})

		// BUG infra.plan.ts:212 — `(infra as ...).queue` dereferences an
		// undefined third argument: `@Handler('eventbridge-sqs', { event })`
		// with no infra crashes with a TypeError instead of getting defaults.
		it('applies the queue defaults when the third argument is omitted', () => {
			const [handler] = plan(queued('ReserveStock')).handlers

			expect(handler.kind === 'eventbridge-sqs' && handler.queue).toEqual({
				batchSize: 10,
				maxReceive: 3,
				visibilityTimeout: '540 seconds',
			})
		})

		it('derives the visibility timeout from a custom function timeout', () => {
			const [handler] = plan(
				queued('ReserveStock', {
					function: {
						timeout: '15 minutes',
					},
				}),
			).handlers

			expect(handler.kind === 'eventbridge-sqs' && handler.queue).toMatchObject(
				{
					visibilityTimeout: '5400 seconds',
				},
			)
		})

		it('caps the derived visibility timeout at 12 hours', () => {
			// Unreachable with a valid timeout (15 min × 6 = 90 min); with an
			// out-of-range one the default still stops at the SQS maximum.
			const details = problems(
				queued('ReserveStock', {
					function: {
						timeout: '10000 minutes',
					},
				}),
			)

			expect(details).toContain(
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.visibilityTimeout "43200 seconds" is shorter than function.timeout "10000 minutes" — AWS rejects the subscription',
			)
		})

		it('keeps optional queue settings only when set', () => {
			const [handler] = plan(
				queued('ReserveStock', {
					queue: {
						batchSize: 100,
						batchWindow: '5 seconds',
						maxConcurrency: 5,
						maxReceive: 4,
						visibilityTimeout: '1 hour',
					},
				}),
			).handlers

			expect(handler.kind === 'eventbridge-sqs' && handler.queue).toEqual({
				batchSize: 100,
				batchWindow: '5 seconds',
				maxConcurrency: 5,
				maxReceive: 4,
				visibilityTimeout: '1 hour',
				visibilityTimeoutDeclared: true,
			})
		})

		it('defaults the schedule payload to {} and omits an unset timezone', () => {
			const [handler] = plan(
				scheduled('Nightly', {
					trigger: {
						schedule: 'rate(1 day)',
					},
				}),
			).handlers

			expect(handler).toEqual({
				domain: 'ord',
				function: {
					architecture: 'arm64',
					handler: 'dist/domains/order/nightly.handler.handler',
					memory: '512 MB',
					timeout: '90 seconds',
				},
				id: 'Nightly',
				kind: 'schedule',
				payload: {},
				schedule: 'rate(1 day)',
				slug: 'nightly',
			})
		})

		it('keeps the schedule payload and timezone', () => {
			const [handler] = plan(
				scheduled('Nightly', {
					trigger: {
						payload: {
							kind: 'nightly',
							tags: [
								'a',
								1,
								true,
								null,
							],
						},
						schedule: 'cron(0 3 * * ? *)',
						timezone: 'America/Sao_Paulo',
					},
				}),
			).handlers

			expect(handler).toMatchObject({
				payload: {
					kind: 'nightly',
					tags: [
						'a',
						1,
						true,
						null,
					],
				},
				schedule: 'cron(0 3 * * ? *)',
				timezone: 'America/Sao_Paulo',
			})
		})
	})

	describe('pattern', () => {
		it('takes detailType from the event name', () => {
			const [handler] = plan(bus('OrderHandler')).handlers

			expect(handler.kind === 'eventbridge' && handler.pattern).toEqual({
				detailType: [
					'order.created',
				],
			})
		})

		it('dedupes and sorts trigger.sources', () => {
			const [handler] = plan(
				queued('ReserveStock', {
					trigger: {
						sources: [
							'orders-api',
							'billing-api',
							'orders-api',
						],
					},
				}),
			).handlers

			expect(handler.kind === 'eventbridge-sqs' && handler.pattern).toEqual({
				detailType: [
					'order.created',
				],
				source: [
					'billing-api',
					'orders-api',
				],
			})
		})

		it('rejects an empty or non-string source', () => {
			expect(
				problems(
					bus('OrderHandler', {
						trigger: {
							sources: [
								'',
							],
						},
					}),
					bus('OtherHandler', {
						trigger: {
							sources: [
								42,
							],
						},
					}),
				),
			).toEqual([
				'OrderHandler (dist/domains/order/orderhandler.handler.js): trigger.sources must hold at least one non-empty string — EventBridge rejects an empty pattern list',
				'OtherHandler (dist/domains/order/otherhandler.handler.js): trigger.sources must hold at least one non-empty string — EventBridge rejects an empty pattern list',
			])
		})

		it('rejects a bus handler without an event', () => {
			expect(
				problems(
					entry('Orphan', {
						source: 'eventbridge',
					}),
				),
			).toEqual([
				'Orphan (dist/domains/order/orphan.handler.js): no { event } or { events } — the events from defineEvent name the bus rule',
			])
		})
	})

	describe('function rules', () => {
		it.each([
			'127 MB',
			'10241 MB',
			'11 GB',
			'512',
		])('rejects memory %s', (memory) => {
			expect(
				problems(
					bus('OrderHandler', {
						function: {
							memory,
						},
					}),
				),
			).toEqual([
				`OrderHandler (dist/domains/order/orderhandler.handler.js): function.memory "${memory}" must be a whole number of MB, 128 MB–10240 MB`,
			])
		})

		it.each([
			'128 MB',
			'10240 MB',
			'10 GB',
		])('accepts memory %s', (memory) => {
			expect(() =>
				plan(
					bus('OrderHandler', {
						function: {
							memory,
						},
					}),
				),
			).not.toThrow()
		})

		it.each([
			'0 seconds',
			'0.5 seconds',
			'901 seconds',
			'16 minutes',
			'1 hour',
			'30s',
		])('rejects timeout %s', (timeout) => {
			expect(
				problems(
					bus('OrderHandler', {
						function: {
							timeout,
						},
					}),
				),
			).toEqual([
				`OrderHandler (dist/domains/order/orderhandler.handler.js): function.timeout "${timeout}" must be whole seconds, 1 second–15 minutes`,
			])
		})

		it.each([
			'1 second',
			'15 minutes',
			'900 seconds',
		])('accepts timeout %s', (timeout) => {
			expect(() =>
				plan(
					bus('OrderHandler', {
						function: {
							timeout,
						},
					}),
				),
			).not.toThrow()
		})

		it.each([
			-1,
			1.5,
			100001,
			'5',
		])('rejects reserved concurrency %s', (reserved) => {
			expect(
				problems(
					bus('OrderHandler', {
						function: {
							concurrency: {
								reserved,
							},
						},
					}),
				),
			).toEqual([
				'OrderHandler (dist/domains/order/orderhandler.handler.js): function.concurrency.reserved must be a non-negative integer',
			])
		})

		it.each([
			-1,
			2.5,
		])('rejects provisioned concurrency %s', (provisioned) => {
			expect(
				problems(
					bus('OrderHandler', {
						function: {
							concurrency: {
								provisioned,
							},
						},
					}),
				),
			).toEqual([
				'OrderHandler (dist/domains/order/orderhandler.handler.js): function.concurrency.provisioned must be a non-negative integer',
			])
		})

		it('rejects provisioned above reserved', () => {
			expect(
				problems(
					bus('OrderHandler', {
						function: {
							concurrency: {
								provisioned: 6,
								reserved: 5,
							},
						},
					}),
				),
			).toEqual([
				'OrderHandler (dist/domains/order/orderhandler.handler.js): function.concurrency.provisioned (6) exceeds reserved (5)',
			])
		})

		it('accepts provisioned equal to reserved, and reserved 0', () => {
			expect(() =>
				plan(
					bus('A', {
						function: {
							concurrency: {
								provisioned: 5,
								reserved: 5,
							},
						},
					}),
					bus('B', {
						function: {
							concurrency: {
								reserved: 0,
							},
						},
					}),
				),
			).not.toThrow()
		})
	})

	describe('queue rules', () => {
		it.each([
			0,
			10001,
			2.5,
		])('rejects batchSize %s', (batchSize) => {
			expect(
				problems(
					queued('ReserveStock', {
						queue: {
							batchSize,
							batchWindow: '1 second',
						},
					}),
				),
			).toContain(
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.batchSize must be an integer 1–10000',
			)
		})

		it.each([
			'301 seconds',
			'6 minutes',
			'1 hour',
			'soon',
		])('rejects batchWindow %s', (batchWindow) => {
			expect(
				problems(
					queued('ReserveStock', {
						queue: {
							batchWindow,
						},
					}),
				),
			).toEqual([
				`ReserveStock (dist/domains/order/reservestock.handler.js): queue.batchWindow "${batchWindow}" must be 0 seconds–5 minutes`,
			])
		})

		it('accepts batchWindow 0 seconds and 5 minutes', () => {
			expect(() =>
				plan(
					queued('A', {
						queue: {
							batchWindow: '0 seconds',
						},
					}),
					queued('B', {
						queue: {
							batchWindow: '5 minutes',
						},
					}),
				),
			).not.toThrow()
		})

		it('requires a batch window of at least 1 second above 10 records', () => {
			expect(
				problems(
					queued('A', {
						queue: {
							batchSize: 11,
						},
					}),
					queued('B', {
						queue: {
							batchSize: 11,
							batchWindow: '0 seconds',
						},
					}),
				),
			).toEqual([
				'A (dist/domains/order/a.handler.js): queue.batchSize above 10 needs queue.batchWindow of at least 1 second (AWS rule)',
				'B (dist/domains/order/b.handler.js): queue.batchSize above 10 needs queue.batchWindow of at least 1 second (AWS rule)',
			])
			expect(() =>
				plan(
					queued('C', {
						queue: {
							batchSize: 10000,
							batchWindow: '1 second',
						},
					}),
				),
			).not.toThrow()
		})

		it.each([
			0,
			1001,
			1.5,
		])('rejects maxReceive %s', (maxReceive) => {
			expect(
				problems(
					queued('ReserveStock', {
						queue: {
							maxReceive,
						},
					}),
				),
			).toEqual([
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.maxReceive must be an integer 1–1000',
			])
		})

		it('rejects a visibility timeout shorter than the function timeout', () => {
			expect(
				problems(
					queued('ReserveStock', {
						function: {
							timeout: '2 minutes',
						},
						queue: {
							visibilityTimeout: '119 seconds',
						},
					}),
				),
			).toEqual([
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.visibilityTimeout "119 seconds" is shorter than function.timeout "2 minutes" — AWS rejects the subscription',
			])
		})

		it('accepts a visibility timeout equal to the function timeout', () => {
			expect(() =>
				plan(
					queued('ReserveStock', {
						function: {
							timeout: '2 minutes',
						},
						queue: {
							visibilityTimeout: '120 seconds',
						},
					}),
				),
			).not.toThrow()
		})

		it.each([
			'13 hours',
			'43201 seconds',
			'forever',
		])('rejects visibility timeout %s', (visibilityTimeout) => {
			expect(
				problems(
					queued('ReserveStock', {
						queue: {
							visibilityTimeout,
						},
					}),
				),
			).toEqual([
				`ReserveStock (dist/domains/order/reservestock.handler.js): queue.visibilityTimeout "${visibilityTimeout}" must be 0 seconds–12 hours`,
			])
		})

		it('accepts a visibility timeout of exactly 12 hours', () => {
			expect(() =>
				plan(
					queued('ReserveStock', {
						queue: {
							visibilityTimeout: '12 hours',
						},
					}),
				),
			).not.toThrow()
		})

		it.each([
			1,
			1001,
			2.5,
		])('rejects maxConcurrency %s', (maxConcurrency) => {
			expect(
				problems(
					queued('ReserveStock', {
						queue: {
							maxConcurrency,
						},
					}),
				),
			).toEqual([
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.maxConcurrency must be an integer 2–1000',
			])
		})

		it('rejects reserved concurrency below maxConcurrency', () => {
			expect(
				problems(
					queued('ReserveStock', {
						function: {
							concurrency: {
								reserved: 4,
							},
						},
						queue: {
							maxConcurrency: 5,
						},
					}),
				),
			).toEqual([
				'ReserveStock (dist/domains/order/reservestock.handler.js): function.concurrency.reserved (4) is below queue.maxConcurrency (5) — Lambda throttles and SQS bounces messages back to the queue',
			])
		})

		it('accepts reserved concurrency equal to maxConcurrency', () => {
			expect(() =>
				plan(
					queued('ReserveStock', {
						function: {
							concurrency: {
								reserved: 5,
							},
						},
						queue: {
							maxConcurrency: 5,
						},
					}),
				),
			).not.toThrow()
		})
	})

	describe('schedule rules', () => {
		it('requires the trigger argument', () => {
			expect(problems(scheduled('Nightly'))).toEqual([
				'Nightly (dist/domains/order/nightly.handler.js): schedule needs the third @Handler argument — `{ trigger: { schedule } }`',
			])
		})

		it.each([
			'every 5 minutes',
			'rate()',
			'cron 0 3 * * ? *',
			'at(2026-01-01T00:00:00)',
		])('rejects schedule %s', (schedule) => {
			expect(
				problems(
					scheduled('Nightly', {
						trigger: {
							schedule,
						},
					}),
				),
			).toEqual([
				`Nightly (dist/domains/order/nightly.handler.js): trigger.schedule "${schedule}" must be rate(...) or cron(...)`,
			])
		})

		it('reports a missing schedule', () => {
			expect(
				problems(
					scheduled('Nightly', {
						trigger: {},
					}),
				),
			).toEqual([
				'Nightly (dist/domains/order/nightly.handler.js): trigger.schedule "undefined" must be rate(...) or cron(...)',
			])
		})

		it.each([
			[
				'a Date',
				new Date(0),
			],
			[
				'a function',
				() => 1,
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
				'a nested Date',
				{
					at: new Date(0),
				},
			],
			[
				'a nested NaN in an array',
				[
					1,
					Number.NaN,
				],
			],
			[
				'undefined inside an object',
				{
					key: undefined,
				},
			],
			[
				'a class instance',
				new Map(),
			],
			[
				'a bigint',
				BigInt(1),
			],
		])('rejects a payload holding %s', (_label, payload) => {
			expect(
				problems(
					scheduled('Nightly', {
						trigger: {
							payload,
							schedule: 'rate(1 hour)',
						},
					}),
				),
			).toEqual([
				'Nightly (dist/domains/order/nightly.handler.js): trigger.payload must be plain JSON — it is stored in the schedule',
			])
		})

		// BUG infra.plan.ts:181 — `trigger.payload ?? {}` replaces an explicit
		// `null` (valid JSON, accepted by isPlainJson) with `{}`.
		it('keeps an explicit null payload', () => {
			const [handler] = plan(
				scheduled('Nightly', {
					trigger: {
						payload: null,
						schedule: 'rate(1 hour)',
					},
				}),
			).handlers

			expect(handler.kind === 'schedule' && handler.payload).toBeNull()
		})

		it.each([
			[
				'a string',
				'go',
			],
			[
				'a number',
				0,
			],
			[
				'false',
				false,
			],
			[
				'nested objects and arrays',
				{
					a: [
						{
							b: 'c',
						},
					],
				},
			],
		])('accepts a payload holding %s', (_label, payload) => {
			const [handler] = plan(
				scheduled('Nightly', {
					trigger: {
						payload,
						schedule: 'rate(1 hour)',
					},
				}),
			).handlers

			expect(handler.kind === 'schedule' && handler.payload).toEqual(payload)
		})
	})

	describe('handler rules', () => {
		// removed sources (or a custom adapter's) can still reach the plan from
		// compiled JavaScript; the type system no longer allows them
		it.each([
			'SQS',
			'SNS',
			'SNS-SQS',
			'CUSTOM',
		])('rejects source %s, which has no infrastructure', (source) => {
			expect(
				problems(
					entry('Consumer', {
						source: source as never,
					}),
				),
			).toEqual([
				`Consumer (dist/domains/order/consumer.handler.js): @Handler('${source}') has no generated infrastructure — workers deploys dynamodb-stream, eventbridge, eventbridge-sqs, s3 and schedule`,
			])
		})

		it.each([
			'Foo$1',
			'_Foo',
			'Café',
			'1Foo',
		])(
			'rejects class name %s, which names the function and queues',
			(className) => {
				expect(
					problems(
						entry(
							className,
							{
								event: 'order.created',
								source: 'eventbridge',
							},
							'dist/domains/order/x.handler.js',
						),
					),
				).toEqual([
					`${className} (dist/domains/order/x.handler.js): class name "${className}" names the function and queues — letters, digits and _ only`,
				])
			},
		)

		it('accepts letters, digits and underscores after a leading letter', () => {
			expect(
				plan(bus('Order_Handler2')).handlers.map((handler) => handler.id),
			).toEqual([
				'Order_Handler2',
			])
		})

		it('rejects two handlers with the same class name', () => {
			expect(
				problems(
					bus('OrderHandler', undefined),
					entry(
						'OrderHandler',
						{
							event: 'order.paid',
							source: 'eventbridge',
						},
						'dist/domains/order/other/order.handler.js',
					),
				),
			).toEqual([
				'OrderHandler (dist/domains/order/other/order.handler.js): class name already used by dist/domains/order/orderhandler.handler.js — it is the SST resource id, rename one',
			])
		})

		it('aggregates every problem of every handler in one InfraError', () => {
			expect(
				problems(
					queued('ReserveStock', {
						function: {
							memory: '64 MB',
							timeout: '20 minutes',
						},
						queue: {
							maxReceive: 0,
						},
					}),
					scheduled('Nightly'),
					entry('Consumer', {
						source: 'SQS' as never,
					}),
				),
			).toEqual([
				'ReserveStock (dist/domains/order/reservestock.handler.js): function.memory "64 MB" must be a whole number of MB, 128 MB–10240 MB',
				'ReserveStock (dist/domains/order/reservestock.handler.js): function.timeout "20 minutes" must be whole seconds, 1 second–15 minutes',
				'ReserveStock (dist/domains/order/reservestock.handler.js): queue.maxReceive must be an integer 1–1000',
				'Nightly (dist/domains/order/nightly.handler.js): schedule needs the third @Handler argument — `{ trigger: { schedule } }`',
				"Consumer (dist/domains/order/consumer.handler.js): @Handler('SQS') has no generated infrastructure — workers deploys dynamodb-stream, eventbridge, eventbridge-sqs, s3 and schedule",
			])
		})
	})

	describe('role and VPC', () => {
		it.each([
			[
				{},
				{
					role: false,
					vpc: false,
				},
			],
			[
				{
					role: true,
				},
				{
					role: true,
					vpc: false,
				},
			],
			[
				{
					role: true,
					vpc: true,
				},
				{
					role: true,
					vpc: true,
				},
			],
		])('takes %j from WorkersModule.register', (infra, expected) => {
			expect(
				planInfra({
					config: {
						...CONFIG,
						...infra,
					},
					domainCodes: DOMAIN_CODES,
					envKeys: [],
					handlers: [
						bus('OrderHandler'),
					],
				}),
			).toMatchObject(expected)
		})
	})

	describe('s3', () => {
		function s3(className: string, infra?: unknown): DiscoveredHandler {
			return entry(className, {
				infra: infra as never,
				source: 's3',
			})
		}

		it('applies defaults: Object Created, queue defaults, no suffix', () => {
			const [handler] = plan(
				s3('Avatar', {
					trigger: {
						path: 'avatars/',
					},
				}),
			).handlers

			expect(handler).toEqual({
				domain: 'ord',
				events: [
					'Object Created',
				],
				function: {
					architecture: 'arm64',
					handler: 'dist/domains/order/avatar.handler.handler',
					memory: '512 MB',
					timeout: '90 seconds',
				},
				id: 'Avatar',
				kind: 's3',
				path: 'avatars/',
				queue: {
					batchSize: 10,
					maxReceive: 3,
					visibilityTimeout: '540 seconds',
				},
				slug: 'avatar',
			})
		})

		it('keeps suffix, dedupes and sorts events, and checks the queue', () => {
			const [handler] = plan(
				s3('Avatar', {
					queue: {
						maxConcurrency: 4,
					},
					trigger: {
						events: [
							'Object Deleted',
							'Object Created',
							'Object Deleted',
						],
						path: 'avatars/',
						suffix: '.png',
					},
				}),
			).handlers

			expect(handler).toMatchObject({
				events: [
					'Object Created',
					'Object Deleted',
				],
				path: 'avatars/',
				queue: {
					maxConcurrency: 4,
				},
				suffix: '.png',
			})
			expect(
				problems(
					s3('Avatar', {
						queue: {
							maxReceive: 0,
						},
						trigger: {
							path: 'avatars/',
						},
					}),
				),
			).toEqual([
				'Avatar (dist/domains/order/avatar.handler.js): queue.maxReceive must be an integer 1–1000',
			])
		})

		it('requires the trigger argument', () => {
			expect(problems(s3('Avatar'))).toEqual([
				'Avatar (dist/domains/order/avatar.handler.js): s3 needs the third @Handler argument — `{ trigger: { path } }`',
			])
		})

		it.each([
			'',
			'/avatars/',
			undefined,
			42,
		])('rejects path %j', (path) => {
			expect(
				problems(
					s3('Avatar', {
						trigger: {
							path,
						},
					}),
				),
			).toEqual([
				`Avatar (dist/domains/order/avatar.handler.js): trigger.path "${path}" must be a key prefix like 'avatars/' — not empty, no leading /`,
			])
		})

		it.each([
			'',
			7,
		])('rejects suffix %j', (suffix) => {
			expect(
				problems(
					s3('Avatar', {
						trigger: {
							path: 'avatars/',
							suffix,
						},
					}),
				),
			).toEqual([
				'Avatar (dist/domains/order/avatar.handler.js): trigger.suffix must be a non-empty string',
			])
		})

		it.each([
			[
				[],
			],
			[
				[
					'Object Restored',
				],
			],
			[
				[
					'Object Created',
					'ObjectCreated:Put',
				],
			],
		])('rejects events %j', (events) => {
			expect(
				problems(
					s3('Avatar', {
						trigger: {
							events,
							path: 'avatars/',
						},
					}),
				),
			).toEqual([
				"Avatar (dist/domains/order/avatar.handler.js): trigger.events must hold 'Object Created' and/or 'Object Deleted'",
			])
		})

		it('requires a project bucket', () => {
			expect(() =>
				planInfra({
					config: {
						project: 'acme',
					},
					domainCodes: DOMAIN_CODES,
					envKeys: [],
					handlers: [
						s3('Avatar', {
							trigger: {
								path: 'avatars/',
							},
						}),
					],
				}),
			).toThrow(
				expect.objectContaining({
					details: [
						'Avatar (dist/domains/order/avatar.handler.js): s3 handlers listen to the project bucket — set WorkersModule.register infra.bucket',
					],
				}),
			)
		})
	})

	describe('project and bucket names', () => {
		function planWith(config: Record<string, unknown>) {
			return planInfra({
				config: config as never,
				domainCodes: DOMAIN_CODES,
				envKeys: [],
				handlers: [
					bus('OrderHandler'),
				],
			})
		}

		function nameProblems(config: Record<string, unknown>) {
			try {
				planWith(config)
			} catch (error) {
				return (error as InfraError).details
			}
			return []
		}

		it('omits an unset bucket and keeps no bus: the bus is always <stage>-<project>-bus', () => {
			const result = planWith({
				project: 'acme',
			})

			expect(result).not.toHaveProperty('bus')
			expect(result).not.toHaveProperty('bucket')
		})

		it('keeps an explicit bucket', () => {
			expect(
				planWith({
					bucket: 'files-2',
					project: 'acme-platform',
				}),
			).toMatchObject({
				bucket: 'files-2',
				project: 'acme-platform',
			})
		})

		it.each([
			'Acme',
			'1acme',
			'acme_platform',
			'acme.platform',
			'',
			'-acme',
			'acme-',
			'acme--platform',
			'acme-marketplace1',
		])('rejects the project %j', (value) => {
			expect(
				nameProblems({
					project: value,
				}),
			).toEqual([
				`WorkersModule.register project: Project "${value}" must be at most 16 lowercase letters, digits and single -, starting with a letter`,
			])
		})

		it('takes a project of 16 characters', () => {
			expect(
				planWith({
					project: 'acme-marketplace',
				}).project,
			).toBe('acme-marketplace')
		})

		it.each([
			'Acme',
			'1acme',
			'acme_platform',
			'acme.platform',
			'',
			'-acme',
		])('rejects the bucket %j', (value) => {
			expect(
				nameProblems({
					bucket: value,
					project: 'acme',
				}),
			).toEqual([
				`WorkersModule.register infra.bucket "${value}" must be lowercase letters, digits and -, starting with a letter`,
			])
		})

		it('rejects a missing project', () => {
			expect(nameProblems({})).toEqual([
				'WorkersModule.register project: Project "undefined" must be a string',
			])
		})

		it('reports name problems together with handler problems', () => {
			expect(
				(() => {
					try {
						planInfra({
							config: {
								project: 'Acme',
							},
							domainCodes: DOMAIN_CODES,
							envKeys: [],
							handlers: [
								scheduled('Nightly'),
							],
						})
					} catch (error) {
						return (error as InfraError).details
					}
				})(),
			).toEqual([
				'WorkersModule.register project: Project "Acme" must be at most 16 lowercase letters, digits and single -, starting with a letter',
				'Nightly (dist/domains/order/nightly.handler.js): schedule needs the third @Handler argument — `{ trigger: { schedule } }`',
			])
		})
	})

	describe('output', () => {
		it('sorts handlers by id and passes project, bucket and envKeys through', () => {
			const result = plan(
				scheduled('Zeta', {
					trigger: {
						schedule: 'rate(1 hour)',
					},
				}),
				bus('Alpha'),
				queued('Mid', {}),
			)

			expect(result.project).toBe('acme')
			expect(result.bucket).toBe('files')
			expect(result.envKeys).toEqual([
				'DATABASE_URL',
			])
			expect(result.handlers.map((handler) => handler.id)).toEqual([
				'Alpha',
				'Mid',
				'Zeta',
			])
		})

		it('is deterministic whatever the discovery order', () => {
			const a = bus('Alpha')
			const b = queued('Beta', {})
			const c = scheduled('Gamma', {
				trigger: {
					schedule: 'rate(1 hour)',
				},
			})

			expect(plan(c, a, b)).toEqual(plan(a, b, c))
		})

		it('returns an empty handler list for no input', () => {
			expect(plan().handlers).toEqual([])
		})
	})
})

describe('planInfra — AWS whole-unit and filter rules', () => {
	it('rejects fractional memory and timeout, which Lambda cannot take', () => {
		expect(
			problems(
				queued('Fractional', {
					function: {
						memory: '128.5 MB',
						timeout: '1.5 seconds',
					},
				}),
			),
		).toEqual([
			'Fractional (dist/domains/order/fractional.handler.js): function.memory "128.5 MB" must be a whole number of MB, 128 MB–10240 MB',
			'Fractional (dist/domains/order/fractional.handler.js): function.timeout "1.5 seconds" must be whole seconds, 1 second–15 minutes',
		])
	})

	it('accepts a whole number of MB written in GB', () => {
		expect(
			plan(
				bus('Gigabyte', {
					function: {
						memory: '1 GB',
					},
				}),
			).handlers[0].function.memory,
		).toBe('1 GB')
	})

	it('reports an invalid timeout once, without a derived visibility error', () => {
		expect(
			problems(
				queued('BadTimeout', {
					function: {
						timeout: '30s',
					},
				}),
			),
		).toEqual([
			'BadTimeout (dist/domains/order/badtimeout.handler.js): function.timeout "30s" must be whole seconds, 1 second–15 minutes',
		])
	})

	it('rejects an empty sources list', () => {
		expect(
			problems(
				bus('NoSources', {
					trigger: {
						sources: [],
					},
				}),
			),
		).toEqual([
			'NoSources (dist/domains/order/nosources.handler.js): trigger.sources must hold at least one non-empty string — EventBridge rejects an empty pattern list',
		])
	})

	it('rejects a timezone that is not IANA and keeps a valid one', () => {
		expect(
			problems(
				scheduled('Nowhere', {
					trigger: {
						schedule: 'rate(1 hour)',
						timezone: 'Mars/Olympus',
					},
				}),
			),
		).toEqual([
			'Nowhere (dist/domains/order/nowhere.handler.js): trigger.timezone "Mars/Olympus" is not an IANA timezone',
		])

		const [handler] = plan(
			scheduled('SaoPaulo', {
				trigger: {
					schedule: 'rate(1 hour)',
					timezone: 'America/Sao_Paulo',
				},
			}),
		).handlers
		expect(handler.kind === 'schedule' && handler.timezone).toBe(
			'America/Sao_Paulo',
		)
	})

	it('rejects a sparse payload array', () => {
		// biome-ignore lint/suspicious/noSparseArray: the hole is what is under test
		const payload = [
			1,
			,
			3,
		]
		expect(
			problems(
				scheduled('Sparse', {
					trigger: {
						payload,
						schedule: 'rate(1 hour)',
					},
				}),
			),
		).toEqual([
			'Sparse (dist/domains/order/sparse.handler.js): trigger.payload must be plain JSON — it is stored in the schedule',
		])
	})

	it('rejects an anonymous handler class', () => {
		expect(problems(bus(''))).toEqual([
			' (dist/domains/order/.handler.js): anonymous @Handler class — its name is the SST resource id',
		])
	})

	it('sorts by code unit, not locale', () => {
		expect(
			plan(bus('beta'), bus('Zeta'), bus('alpha')).handlers.map(
				(handler) => handler.id,
			),
		).toEqual([
			'Zeta',
			'alpha',
			'beta',
		])
	})

	it('names resources by the class in kebab-case, without Handler', () => {
		expect(
			plan(bus('SendWelcomeEmailHandler'), bus('NotifyOrder')).handlers.map(
				(handler) => handler.slug,
			),
		).toEqual([
			'notify-order',
			'send-welcome-email',
		])
	})

	it('refuses two classes that would name the same resources', () => {
		expect(problems(bus('SendEmail'), bus('SendEmailHandler'))).toEqual([
			'SendEmailHandler (dist/domains/order/sendemailhandler.handler.js): names its resources "ord-send-email", as SendEmail does — rename one',
		])
	})
})

describe('planInfra: the domain code names a handler', () => {
	function planned(...handlers: DiscoveredHandler[]) {
		return planInfra({
			config: CONFIG,
			domainCodes: {
				billing: 'bil',
				'billing-catalog': 'cat',
			},
			envKeys: [],
			handlers,
		})
	}

	function at(file: string, className = 'ExpireCheckoutSessions') {
		return entry(
			className,
			{
				infra: {
					trigger: {
						schedule: 'rate(1 minute)',
					},
				} as never,
				source: 'schedule',
			},
			file,
		)
	}

	it('takes the declared code of domains/<domain>/', () => {
		const [handler] = planned(
			at('dist/domains/billing/expire-checkout-sessions.handler.js'),
		).handlers

		expect(handler.domain).toBe('bil')
		expect(handler.slug).toBe('expire-checkout-sessions')
	})

	it('tells billing from billing-catalog by the whole folder', () => {
		expect(
			planned(at('dist/domains/billing-catalog/archive.handler.js')).handlers[0]
				.domain,
		).toBe('cat')
	})

	it('gives a library consumer its fixed code', () => {
		expect(
			planned(
				at(
					'dist/notifications/send-notification.handler.js',
					'SendNotificationHandler',
				),
				at(
					'dist/database-translation/translate-content.handler.js',
					'TranslateContentHandler',
				),
			).handlers.map((handler) => `${handler.domain}-${handler.slug}`),
		).toEqual([
			'ntf-send-notification',
			'trl-translate-content',
		])
	})

	it('refuses a handler whose domain declares no code, or that sits in no domain', () => {
		expect(() =>
			planned(
				at('dist/domains/spot/check-wind.handler.js', 'CheckWind'),
				at('dist/check-sea.handler.js', 'CheckSea'),
			),
		).toThrow(
			expect.objectContaining({
				details: [
					"CheckWind (dist/domains/spot/check-wind.handler.js): no domain code — a handler sits in domains/<domain>/ with the domain's code declared in the root package.json (turystack.domainCodes), or is a library consumer (notifications/, database-translation/)",
					"CheckSea (dist/check-sea.handler.js): no domain code — a handler sits in domains/<domain>/ with the domain's code declared in the root package.json (turystack.domainCodes), or is a library consumer (notifications/, database-translation/)",
				],
			}),
		)
	})

	it('lets two domains each have a handler of the same name', () => {
		expect(
			planned(
				at('dist/domains/billing/archive.handler.js', 'Archive'),
				at('dist/domains/billing-catalog/archive.handler.js', 'ArchiveHandler'),
			).handlers.map((handler) => `${handler.domain}-${handler.slug}`),
		).toEqual([
			'bil-archive',
			'cat-archive',
		])
	})
})
