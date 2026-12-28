import { type DynamicModule, Module } from '@nestjs/common'

import { PublisherModule } from '@/publisher/publisher.module.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import { AwsServerlessAdapter } from '@/workers/aws/index.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import { infraRegistry } from '@/workers/workers.decorator.js'
import { ServerlessService } from '@/workers/workers.service.js'
import type { WorkersModuleOptions } from '@/workers/workers.types.js'

@Module({})
export class WorkersModule {
	/**
	 * Registers the workers side of the events lib globally: event parsing for
	 * {@link Serverless.create}, and the publisher — a handler that reacts to
	 * one event and publishes another injects `PublisherService` directly.
	 *
	 * Declare it once, in a module every handler imports
	 * (`apps/workers/src/workers.module.ts`): the infra CLI reads `project` and
	 * `infra` from it and requires every handler to agree.
	 */
	static register(options: WorkersModuleOptions): DynamicModule {
		// the infra CLI imports the handlers and reads this, without booting Nest
		infraRegistry.push({
			bucket: options.infra?.bucket,
			project: options.project,
			role: options.infra?.role,
			vpc: options.infra?.vpc,
		})
		return {
			exports: [
				PublisherService,
				ServerlessService,
			],
			global: true,
			module: WorkersModule,
			providers: [
				{
					provide: SERVERLESS_ADAPTER,
					useValue: new AwsServerlessAdapter(),
				},
				ServerlessService,
				...PublisherModule.providers(options),
			],
		}
	}
}
