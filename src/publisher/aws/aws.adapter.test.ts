import { PutEventsCommand } from '@aws-sdk/client-eventbridge'
import superjson from 'superjson'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { wrapEnvelope } from '@/contract/envelope.js'
import type { AwsPublisherClients } from '@/publisher/aws/aws.adapter.js'
import { AwsAdapter } from '@/publisher/aws/aws.adapter.js'

const mockEventBridgeSend = vi.fn()

const mockClients: AwsPublisherClients = {
	eventBridge: {
		busName: 'orders-bus',
		client: {
			send: mockEventBridgeSend,
		} as unknown as AwsPublisherClients['eventBridge']['client'],
		source: 'orders-api',
	},
}

describe('AwsAdapter', () => {
	let adapter: AwsAdapter

	beforeEach(() => {
		vi.clearAllMocks()
		adapter = new AwsAdapter(mockClients)
	})

	describe('publish (EventBridge)', () => {
		it('should put an event on the configured bus', async () => {
			const data = {
				orderId: '123',
				total: 99.9,
			}

			await adapter.publish({
				data,
				name: 'order-created',
			})

			expect(mockEventBridgeSend).toHaveBeenCalledTimes(1)

			const command = mockEventBridgeSend.mock.calls[0][0]
			expect(command).toBeInstanceOf(PutEventsCommand)
			expect(command.input).toEqual({
				Entries: [
					{
						Detail: superjson.stringify(wrapEnvelope(data)),
						DetailType: 'order-created',
						EventBusName: 'orders-bus',
						Source: 'orders-api',
					},
				],
			})
		})

		it('should serialize complex data with superjson', async () => {
			const data = {
				createdAt: new Date('2024-01-01'),
				name: 'test',
			}

			await adapter.publish({
				data,
				name: 'test-event',
			})

			const command = mockEventBridgeSend.mock.calls[0][0]
			const detail = command.input.Entries[0].Detail

			expect(detail).toBe(superjson.stringify(wrapEnvelope(data)))

			// Round-trip rather than string equality alone: what matters is that
			// the consumer gets a Date back, not a string that looks like one.
			const restored = superjson.parse<{
				data: typeof data
			}>(detail)

			expect(restored.data.createdAt).toBeInstanceOf(Date)
			expect(restored.data.createdAt.toISOString()).toBe(
				'2024-01-01T00:00:00.000Z',
			)
		})

		it('should carry the correlation id on the wire', async () => {
			await adapter.publish({
				correlationId: 'req-abc',
				data: {
					orderId: '789',
				},
				name: 'order.created',
			})

			const detail =
				mockEventBridgeSend.mock.calls[0][0].input.Entries[0].Detail
			const restored = superjson.parse<{
				turystack: Record<string, unknown>
			}>(detail)

			expect(restored.turystack.correlation_id).toBe('req-abc')
			expect(restored.turystack).not.toHaveProperty('correlationId')
		})
	})

	it('resends a stored detail byte for byte, under the source stored with it', async () => {
		await adapter.publish({
			data: undefined,
			detail: '{"stored":true}',
			name: 'order.created',
			source: 'orders-worker',
		})

		expect(adapter.source).toBe('orders-api')
		expect(mockEventBridgeSend.mock.calls[0][0].input.Entries).toEqual([
			{
				Detail: '{"stored":true}',
				DetailType: 'order.created',
				EventBusName: 'orders-bus',
				Source: 'orders-worker',
			},
		])
	})

	// PutEvents answers 200 with the failure inside — ignoring it would log a
	// success for an event nobody received.
	describe('refused entries', () => {
		it('rejects when EventBridge refuses the entry', async () => {
			mockEventBridgeSend.mockResolvedValueOnce({
				Entries: [
					{
						ErrorCode: 'ThrottlingException',
						ErrorMessage: 'Rate exceeded',
					},
				],
				FailedEntryCount: 1,
			})

			await expect(
				adapter.publish({
					data: {},
					name: 'order.created',
				}),
			).rejects.toThrow('EventBridge refused `order.created`: Rate exceeded')
		})

		it('names the refusal by its code when EventBridge gives no message', async () => {
			mockEventBridgeSend.mockResolvedValueOnce({
				Entries: [
					{
						ErrorCode: 'InternalFailure',
					},
				],
				FailedEntryCount: 1,
			})

			await expect(
				adapter.publish({
					data: {},
					name: 'order.created',
				}),
			).rejects.toThrow('EventBridge refused `order.created`: InternalFailure')
		})

		it('rejects when the count reports a failure the entries do not name', async () => {
			mockEventBridgeSend.mockResolvedValueOnce({
				Entries: [],
				FailedEntryCount: 1,
			})

			await expect(
				adapter.publish({
					data: {},
					name: 'order.created',
				}),
			).rejects.toThrow('without naming them')
		})

		it('resolves when the entry went through', async () => {
			mockEventBridgeSend.mockResolvedValueOnce({
				Entries: [
					{
						EventId: 'e-1',
					},
				],
				FailedEntryCount: 0,
			})

			await expect(
				adapter.publish({
					data: {},
					name: 'order.created',
				}),
			).resolves.toBeUndefined()
		})
	})
})
