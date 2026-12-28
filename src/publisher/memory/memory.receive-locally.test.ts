import 'reflect-metadata'

import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import { AwsAdapter } from '@/publisher/aws/index.js'
import { MemoryPublisherAdapter } from '@/publisher/memory/memory.adapter.js'
import { PublisherService } from '@/publisher/publisher.service.js'

const NoteCreated = defineEvent(
	'note.created',
	z.object({
		created_at: z.date(),
		identifier: z.string(),
	}),
)

const NoteDeleted = defineEvent(
	'note.deleted',
	z.object({
		identifier: z.string(),
	}),
)

describe('the memory publisher, delivering in-process', () => {
	it('hands each publication to the receivers of its name, as the wire carries it', async () => {
		const adapter = new MemoryPublisherAdapter()
		const publisherService = new PublisherService(adapter)
		const received: unknown[] = []
		const createdAt = new Date('2026-12-02T10:00:00.000Z')

		expect(
			publisherService.receiveLocally(
				[
					NoteCreated.name,
				],
				(envelope) => {
					received.push(envelope)
				},
			),
		).toBe(true)

		publisherService.publish(NoteCreated, {
			created_at: createdAt,
			identifier: 'n-1',
		})
		publisherService.publish(NoteDeleted, {
			identifier: 'n-1',
		})
		await publisherService.flush()

		expect(received).toEqual([
			{
				data: {
					created_at: createdAt,
					identifier: 'n-1',
				},
				name: 'note.created',
			},
		])
		expect(adapter.records.map((record) => record.name)).toEqual([
			'note.created',
			'note.deleted',
		])
	})

	it('logs a receiver that fails without throwing to the publisher', async () => {
		const adapter = new MemoryPublisherAdapter()
		const publisherService = new PublisherService(adapter)

		publisherService.receiveLocally(
			[
				NoteDeleted.name,
			],
			() => {
				throw new Error('render failed')
			},
		)

		expect(() =>
			publisherService.publish(NoteDeleted, {
				identifier: 'n-1',
			}),
		).not.toThrow()
		await expect(publisherService.flush()).resolves.toBeUndefined()
		expect(adapter.records).toHaveLength(1)
	})

	it('answers false on a real bus, whose events reach the workers', () => {
		const publisherService = new PublisherService(
			new AwsAdapter({
				eventBridge: {
					busName: 'dev-acme-bus',
					client: {
						send: vi.fn(),
					} as never,
					source: 'acme',
				},
			}),
		)

		expect(publisherService.receiveLocally([], () => {})).toBe(false)
	})
})
