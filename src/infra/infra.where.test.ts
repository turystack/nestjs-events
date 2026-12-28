import { describe, expect, it } from 'vitest'

import { architectureOf } from '@/infra/infra.architecture.js'
import type { DiscoveredHandler } from '@/infra/infra.discover.js'
import { eventPatternOf, localPlan } from '@/infra/infra.local.js'
import { type PlannedHandler, planInfra } from '@/infra/infra.plan.js'
import { runStack } from '@/infra/infra.render.harness.js'
import { renderGenerated } from '@/infra/infra.render.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'

/**
 * A handler's `where` in every place a bus rule is generated: the plan,
 * the SST stack (`deploy`, `dev`), the emulator's rule (`local`) and the
 * architecture document.
 */

const INTENT_FILTER = {
	intent: [
		'event_ticket',
	],
} as const

/** The rule proven on Floci (scratchpad/poc-floci-filter/run2.sh). */
const FLOCI_PROVEN_PATTERN = JSON.parse(
	'{"detail-type":["billing.invoice_paid"],"detail":{"json":{"data":{"intent":["event_ticket"]}}}}',
)

function entry(
	className: string,
	metadata: HandlerMetadata,
): DiscoveredHandler {
	return {
		className,
		file: `dist/domains/billing/${className.toLowerCase()}.handler.js`,
		metadata,
	}
}

function plan(...handlers: DiscoveredHandler[]) {
	return planInfra({
		config: {
			project: 'acme',
		},
		domainCodes: {
			billing: 'bil',
		},
		envKeys: [],
		handlers,
	})
}

const filtered = entry('SettleEventTicket', {
	event: 'billing.invoice_paid',
	source: 'eventbridge-sqs',
	where: INTENT_FILTER,
})

const filteredBus = entry('ExpireEventTicket', {
	event: 'billing.invoice_paid',
	infra: {
		trigger: {
			sources: [
				'acme',
			],
		},
	} as never,
	source: 'eventbridge',
	where: {
		amount: {
			'anything-but': [
				0,
			],
		},
		voucher: {
			exists: false,
		},
	},
})

const unfiltered = entry('AnyInvoice', {
	event: 'billing.invoice_paid',
	source: 'eventbridge-sqs',
})

function handlerOf(
	id: string,
	...handlers: DiscoveredHandler[]
): PlannedHandler {
	const found = plan(...handlers).handlers.find((handler) => handler.id === id)
	if (!found) {
		throw new Error(`no planned handler ${id}`)
	}
	return found
}

describe('planInfra with where', () => {
	it('adds the detail filter under the envelope path beside the detail-type', () => {
		const handler = handlerOf('SettleEventTicket', filtered)

		expect(handler).toMatchObject({
			kind: 'eventbridge-sqs',
			pattern: {
				detail: {
					json: {
						data: {
							intent: [
								'event_ticket',
							],
						},
					},
				},
				detailType: [
					'billing.invoice_paid',
				],
			},
			where: INTENT_FILTER,
		})
	})

	it('keeps source and every operator on a direct bus handler', () => {
		const handler = handlerOf('ExpireEventTicket', filteredBus)

		expect(handler.kind).toBe('eventbridge')
		expect(handler.kind === 'eventbridge' && handler.pattern).toEqual({
			detail: {
				json: {
					data: {
						amount: [
							{
								'anything-but': [
									0,
								],
							},
						],
						voucher: [
							{
								exists: false,
							},
						],
					},
				},
			},
			detailType: [
				'billing.invoice_paid',
			],
			source: [
				'acme',
			],
		})
	})

	it('plans a handler without where exactly as before: no detail, no where', () => {
		const handler = handlerOf('AnyInvoice', unfiltered)

		expect(handler).not.toHaveProperty('where')
		expect(handler.kind === 'eventbridge-sqs' && handler.pattern).toEqual({
			detailType: [
				'billing.invoice_paid',
			],
		})
	})

	it('filters a multi-event rule with one detail for every detail-type', () => {
		const handler = handlerOf(
			'Marketplace',
			entry('Marketplace', {
				events: [
					'billing.invoice_refunded',
					'billing.invoice_paid',
				],
				source: 'eventbridge-sqs',
				where: {
					intent: [
						'marketplace',
					],
				},
			}),
		)

		expect(handler.kind === 'eventbridge-sqs' && handler.pattern).toEqual({
			detail: {
				json: {
					data: {
						intent: [
							'marketplace',
						],
					},
				},
			},
			detailType: [
				'billing.invoice_paid',
				'billing.invoice_refunded',
			],
		})
	})
})

describe('renderGenerated with where (SST: deploy and dev)', () => {
	it('subscribes the queue with the detail filter in the rule pattern', () => {
		const run = runStack(renderGenerated(plan(filtered)), {
			stage: 'dev',
		})

		expect(run.byId('SettleEventTicketRule').args.pattern).toEqual({
			detail: {
				json: {
					data: {
						intent: [
							'event_ticket',
						],
					},
				},
			},
			detailType: [
				'billing.invoice_paid',
			],
		})
	})

	it('subscribes a direct bus handler with the filter, operators quoted', () => {
		const source = renderGenerated(plan(filteredBus))
		const run = runStack(source, {
			stage: 'dev',
		})

		expect(source).toContain("'anything-but': [")
		expect(run.byId('ExpireEventTicketRule').args.pattern).toMatchObject({
			detail: {
				json: {
					data: {
						amount: [
							{
								'anything-but': [
									0,
								],
							},
						],
						voucher: [
							{
								exists: false,
							},
						],
					},
				},
			},
		})
	})

	it('renders a handler without where byte-for-byte as before', () => {
		const withoutWhere = renderGenerated(plan(unfiltered))

		expect(withoutWhere).not.toContain('detail:')
	})

	it('is deterministic: the same where renders the same bytes', () => {
		expect(renderGenerated(plan(filtered, filteredBus))).toBe(
			renderGenerated(plan(filteredBus, filtered)),
		)
	})
})

describe('the emulator rule with where (local)', () => {
	it('is the pattern Floci was proven to filter with', () => {
		const rule = localPlan(plan(filtered), 'local').resources.find(
			(resource) => resource.type === 'rule',
		)

		expect(rule).toBeDefined()
		expect(
			JSON.parse(
				(
					rule as {
						pattern: string
					}
				).pattern,
			),
		).toEqual(FLOCI_PROVEN_PATTERN)
	})

	it('spells detail in EventBridge JSON, beside detail-type and source', () => {
		expect(
			JSON.parse(
				eventPatternOf({
					detail: {
						json: {
							data: {
								x: [
									{
										exists: true,
									},
								],
							},
						},
					},
					detailType: [
						'a',
					],
					source: [
						's',
					],
				}),
			),
		).toEqual({
			detail: {
				json: {
					data: {
						x: [
							{
								exists: true,
							},
						],
					},
				},
			},
			'detail-type': [
				'a',
			],
			source: [
				's',
			],
		})
	})

	it('is unchanged for a handler without where', () => {
		expect(
			eventPatternOf({
				detailType: [
					'billing.invoice_paid',
				],
			}),
		).toBe('{"detail-type":["billing.invoice_paid"]}')
	})
})

describe('architectureOf with where', () => {
	it('carries the filter as declared on the handler’s trigger', () => {
		const architecture = architectureOf(plan(filtered, unfiltered))
		const byId = new Map(
			architecture.handlers.map((handler) => [
				handler.id,
				handler,
			]),
		)

		expect(byId.get('SettleEventTicket')?.trigger).toEqual({
			detailTypes: [
				'billing.invoice_paid',
			],
			type: 'event',
			where: INTENT_FILTER,
		})
		expect(byId.get('AnyInvoice')?.trigger).not.toHaveProperty('where')
	})
})
