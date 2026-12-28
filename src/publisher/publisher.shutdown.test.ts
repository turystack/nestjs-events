import {
	Global,
	Injectable,
	Module,
	type OnApplicationShutdown,
} from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { describe, expect, it } from 'vitest'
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

/** Stands in for the database lifecycle: it ends its pool on application shutdown. */
@Injectable()
class Pool implements OnApplicationShutdown {
	closed = false

	onApplicationShutdown(): void {
		this.closed = true
	}
}

function slowAdapter(pool: () => Pool, seen: boolean[]): PublisherAdapter {
	return {
		publish: async () => {
			await new Promise((resolve) => {
				setTimeout(resolve, 10)
			})
			// What the outbox mark does after the send: it needs the pool open.
			seen.push(pool().closed)
		},
	}
}

/**
 * Nest runs `onApplicationShutdown` module by module; global modules all sit
 * at the same distance, and among them the one imported first shuts down
 * last. Here the publisher is imported before the pool, as in an app that
 * registers its PublisherModule before its DatabaseModule: the pool ends
 * before the publisher's own shutdown hook runs.
 */
async function closeApplication() {
	const seen: boolean[] = []
	let pool: Pool | undefined

	@Global()
	@Module({
		exports: [
			PublisherService,
		],
		providers: [
			{
				inject: [
					Pool,
				],
				provide: PublisherService,
				useFactory: (instance: Pool) => {
					pool = instance
					return new PublisherService(slowAdapter(() => instance, seen))
				},
			},
		],
	})
	class PublisherModule {}

	@Global()
	@Module({
		exports: [
			Pool,
		],
		providers: [
			Pool,
		],
	})
	class PoolModule {}

	@Module({
		imports: [
			PublisherModule,
			PoolModule,
		],
	})
	class AppModule {}

	const moduleRef = await Test.createTestingModule({
		imports: [
			AppModule,
		],
	}).compile()
	await moduleRef.init()

	moduleRef.get(PublisherService).publish(OrderCreated, {
		orderId: '1',
	})
	await moduleRef.close()

	return {
		closed: pool?.closed,
		seen,
	}
}

describe('PublisherService — application shutdown', () => {
	it('delivers what is in flight before any provider ends its connections', async () => {
		const { closed, seen } = await closeApplication()

		expect(seen).toEqual([
			false,
		])
		expect(closed).toBe(true)
	})
})
