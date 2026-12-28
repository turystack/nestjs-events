import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { asyncApiDocument } from '@/contract/asyncapi.js'
import { defineEvent } from '@/contract/event.js'

const RoleCreated = defineEvent(
	'iam.role_created',
	z.object({
		identifier: z.uuid(),
		name: z.string(),
	}),
)

describe('asyncApiDocument', () => {
	it('writes one channel per event, tagged by domain, its message the envelope around the payload', () => {
		const document = asyncApiDocument({
			events: [
				{
					consumedBy: [
						'AuditRoleHandler',
					],
					description: 'A role was created.',
					event: RoleCreated,
					publishedBy: 'CreateRoleUseCase',
				},
			],
			title: 'Acme events',
			version: '1.0.0',
		})

		expect(document).toMatchObject({
			asyncapi: '3.0.0',
			channels: {
				role_created: {
					address: 'iam.role_created',
					tags: [
						{
							name: 'iam',
						},
					],
				},
			},
			components: {
				messages: {
					role_created: {
						name: 'iam.role_created',
						payload: {
							properties: {
								data: {
									properties: {
										identifier: {
											format: 'uuid',
											type: 'string',
										},
										name: {
											type: 'string',
										},
									},
									type: 'object',
								},
								turystack: {
									properties: {
										version: {
											const: 2,
										},
									},
								},
							},
						},
					},
				},
			},
			operations: {
				AuditRoleHandler_receives_role_created: {
					action: 'receive',
					title: 'AuditRoleHandler receives iam.role_created',
				},
				iam_publishes_role_created: {
					action: 'send',
					title: 'CreateRoleUseCase publishes iam.role_created',
				},
			},
		})
	})

	it('types a date field as a date-time string, nullable or not', () => {
		const PaymentCaptured = defineEvent(
			'billing.payment_captured',
			z.object({
				captured_at: z.date(),
				refunded_at: z.date().nullable(),
			}),
		)

		const document = asyncApiDocument({
			events: [
				{
					description: 'A payment was captured.',
					event: PaymentCaptured,
					publishedBy: 'CapturePaymentUseCase',
				},
			],
			title: 'Acme events',
			version: '1.0.0',
		})

		const { components } = document as {
			components: {
				messages: Record<
					string,
					{
						payload: {
							properties: {
								data: {
									properties: Record<string, unknown>
								}
							}
						}
					}
				>
			}
		}
		expect(
			components.messages.payment_captured?.payload.properties.data.properties,
		).toEqual({
			captured_at: {
				format: 'date-time',
				type: 'string',
			},
			refunded_at: {
				anyOf: [
					{
						format: 'date-time',
						type: 'string',
					},
					{
						type: 'null',
					},
				],
			},
		})
	})

	it('is its own channel and domain when the event has no domain, received by nobody yet', () => {
		const document = asyncApiDocument({
			events: [
				{
					description: 'The nightly import ended.',
					event: defineEvent('imported', z.object({})),
					publishedBy: 'ImportOrchestrator',
				},
			],
			title: 'Acme events',
			version: '1.0.0',
		})

		expect(document.channels).toMatchObject({
			imported: {
				address: 'imported',
				tags: [
					{
						name: 'imported',
					},
				],
			},
		})
		expect(Object.keys(document.operations as object)).toEqual([
			'imported_publishes_imported',
		])
	})

	it('keeps both channels when two domains have an event of the same name', () => {
		const document = asyncApiDocument({
			events: [
				'iam.member_invited',
				'event.member_invited',
				'iam.role_created',
			].map((name) => ({
				description: 'It happened.',
				event: defineEvent(name, z.object({})),
				publishedBy: 'SomeUseCase',
			})),
			title: 'Acme events',
			version: '1.0.0',
		})

		expect(Object.keys(document.channels as object)).toEqual([
			'iam.member_invited',
			'event.member_invited',
			'role_created',
		])
		expect(
			Object.keys(
				(
					document.components as {
						messages: object
					}
				).messages,
			),
		).toHaveLength(3)
	})

	it('refuses an event listed twice', () => {
		const event = {
			description: 'A role was created.',
			event: RoleCreated,
			publishedBy: 'CreateRoleUseCase',
		}

		expect(() =>
			asyncApiDocument({
				events: [
					event,
					event,
				],
				title: 'Acme events',
				version: '1.0.0',
			}),
		).toThrow("'iam.role_created' is listed twice")
	})
})
