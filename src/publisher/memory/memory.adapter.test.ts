import { Injectable } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import { MemoryPublisherAdapter } from '@/publisher/memory/memory.adapter.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherModule } from '@/publisher/publisher.module.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import { publishedEvents } from '@/testing/testing.published.js'
import { PublisherTestingModule } from '@/testing/testing.publisher.js'
import { WorkersModule } from '@/workers/workers.module.js'

/** The SDK must never be reached by the memory adapter. */
const send = vi.fn()
vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = send
	},
	PutEventsCommand: class {},
}))

const UserSignedUp = defineEvent(
	'iam.user_signed_up',
	z.object({
		created_at: z.date(),
		identifier: z.string(),
	}),
)

const MemberJoined = defineEvent(
	'iam.member_joined',
	z.object({
		identifier: z.string(),
	}),
)

@Injectable()
class SignUp {
	constructor(private readonly publisher: PublisherService) {}

	execute(identifier: string) {
		this.publisher.publish(UserSignedUp, {
			created_at: new Date('2026-11-28T00:00:00.000Z'),
			identifier,
		})
		this.publisher.publish(MemberJoined, {
			identifier,
		})
	}
}

async function appWith(transport: 'bus' | 'test') {
	return Test.createTestingModule({
		imports: [
			transport === 'test'
				? PublisherTestingModule.register({
						project: 'acme',
					})
				: PublisherModule.register({
						project: 'acme',
					}),
		],
		providers: [
			SignUp,
		],
	}).compile()
}

describe('PublisherTestingModule.register (the memory adapter)', () => {
	it('needs no bus name: nothing is delivered', async () => {
		const previous = process.env.EVENT_BUS_NAME
		delete process.env.EVENT_BUS_NAME
		try {
			const app = await appWith('test')

			expect(app.get(PUBLISHER_ADAPTER)).toBeInstanceOf(MemoryPublisherAdapter)
		} finally {
			if (previous !== undefined) {
				process.env.EVENT_BUS_NAME = previous
			}
		}
	})

	it('records each publication once, in order, and never reaches EventBridge', async () => {
		const app = await appWith('test')
		const published = publishedEvents(app)

		app.get(SignUp).execute('u-1')
		await app.get(PublisherService).flush()

		expect(published.names()).toEqual([
			'iam.user_signed_up',
			'iam.member_joined',
		])
		expect(published.of(UserSignedUp)).toEqual([
			{
				created_at: new Date('2026-11-28T00:00:00.000Z'),
				identifier: 'u-1',
			},
		])
		expect(published.of(UserSignedUp)[0].created_at).toBeInstanceOf(Date)
		expect(published.count(MemberJoined)).toBe(1)
		expect(published.all()).toHaveLength(2)
		expect(send).not.toHaveBeenCalled()
	})

	it('still refuses a payload its schema rejects, before recording it', async () => {
		const app = await appWith('test')
		const published = publishedEvents(app)

		expect(() =>
			app.get(PublisherService).publish(MemberJoined, {
				identifier: 1 as unknown as string,
			}),
		).toThrow()
		expect(published.all()).toEqual([])
	})

	it('records the payload as it was at publish time', async () => {
		const app = await appWith('test')
		const published = publishedEvents(app)
		const data = {
			identifier: 'm-1',
		}

		app.get(PublisherService).publish(MemberJoined, data)
		data.identifier = 'changed'

		expect(published.of(MemberJoined)).toEqual([
			{
				identifier: 'm-1',
			},
		])
	})

	it('clears between tests', async () => {
		const app = await appWith('test')
		const published = publishedEvents(app)

		app.get(SignUp).execute('u-1')
		published.clear()

		expect(published.all()).toEqual([])
		expect(published.count(UserSignedUp)).toBe(0)
	})

	it('stands in for the workers bus too, for a handler that publishes', async () => {
		const app = await Test.createTestingModule({
			imports: [
				WorkersModule.register({
					project: 'acme',
				}),
			],
			providers: [
				SignUp,
			],
		})
			.overrideProvider(PUBLISHER_ADAPTER)
			.useValue(new MemoryPublisherAdapter())
			.compile()

		app.get(SignUp).execute('u-2')

		expect(publishedEvents(app).names()).toEqual([
			'iam.user_signed_up',
			'iam.member_joined',
		])
	})

	it('refuses to read an app that publishes for real', async () => {
		process.env.EVENT_BUS_NAME = 'dev-acme-bus'
		const app = await appWith('bus')

		expect(() => publishedEvents(app)).toThrow(
			'publishedEvents needs PublisherTestingModule.register({ project })',
		)
	})
})
