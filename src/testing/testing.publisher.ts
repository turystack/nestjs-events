import { type DynamicModule, Module } from '@nestjs/common'

import { MemoryPublisherAdapter } from '@/publisher/memory/memory.adapter.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherService } from '@/publisher/publisher.service.js'

/** Options of {@link PublisherTestingModule.register}. */
export type PublisherTestingModuleOptions = {
	/** Project name, as the app's `PublisherModule` declares it. */
	project: string
}

/**
 * The publisher of a unit or integration test: `PublisherService` on the
 * memory adapter, which records each publication — read with
 * `publishedEvents(app)` — and hands it to the in-process receivers
 * (`receiveLocally`, the notification worker of `@turystack/nestjs-notifications`), so
 * the test reads what a flow sent without a bus.
 *
 * Only a test builds it. A running app has no in-memory transport: locally
 * it publishes to the emulator `nestjs-events local` provisions, on a stage
 * to AWS (`PublisherModule`). Nothing in the environment selects this
 * module — it is imported by a test file, by name.
 *
 * @example
 * ```ts
 * const app = await Test.createTestingModule({
 *   imports: [PublisherTestingModule.register({ project: 'acme' })],
 *   providers: [SignUpUseCase],
 * }).compile()
 * const published = publishedEvents(app)
 * ```
 */
@Module({})
export class PublisherTestingModule {
	static register(_options: PublisherTestingModuleOptions): DynamicModule {
		return {
			exports: [
				PublisherService,
			],
			global: true,
			module: PublisherTestingModule,
			providers: [
				{
					provide: PUBLISHER_ADAPTER,
					useFactory: () => new MemoryPublisherAdapter(),
				},
				PublisherService,
			],
		}
	}
}
