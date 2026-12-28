import { Inject, Module } from '@nestjs/common'
import {
	DatabaseModule,
	DatabaseService,
	defineDatabaseSchema,
} from '@turystack/nestjs-database'
import { LoggerService } from '@turystack/nestjs-logger'

import { resolveSqlTag } from '@/context.js'

import {
	OUTBOX_DATABASE_ENV,
	OUTBOX_RELAY_DEDUPLICATION_OFF,
	OUTBOX_RELAY_SCHEDULE,
	OUTBOX_RELAY_TIMEOUT,
	relayOutbox,
} from '@/outbox/outbox.relay.js'
import { eventOutboxTables } from '@/outbox/outbox.schema.js'
import { OutboxStore, type SqlExecutor } from '@/outbox/outbox.store.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherModule } from '@/publisher/publisher.module.js'
import { AwsServerlessAdapter } from '@/workers/aws/index.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import { Handler } from '@/workers/workers.decorator.js'
import { ServerlessService } from '@/workers/workers.service.js'

/**
 * The outbox relay: once a minute, resends every event the publisher
 * committed and did not send, then deletes what was sent days ago. Shipped
 * whole by this package — the workers stack deploys it on its own when the
 * project has a database (`DATABASE_URL`); the project writes nothing.
 */
@Handler(
	'schedule',
	{
		deduplication: {
			disabled: OUTBOX_RELAY_DEDUPLICATION_OFF,
		},
	},
	{
		function: {
			timeout: OUTBOX_RELAY_TIMEOUT,
		},
		trigger: {
			schedule: OUTBOX_RELAY_SCHEDULE,
		},
	},
)
export class RelayEventOutboxHandler {
	private readonly _logger = new LoggerService('RelayEventOutboxHandler')

	constructor(
		@Inject(DatabaseService) private readonly databaseService: DatabaseService,
		@Inject(PUBLISHER_ADAPTER) private readonly adapter: PublisherAdapter,
	) {}

	async execute(): Promise<void> {
		const sql = await resolveSqlTag()
		if (!sql) {
			throw new Error('[events] the outbox relay needs drizzle-orm')
		}
		const result = await relayOutbox({
			adapter: this.adapter,
			executor: () => this.databaseService.raw as SqlExecutor,
			store: new OutboxStore(sql),
		})
		this._logger.info('Outbox relayed', result)
		if (result.pending.parked > 0) {
			this._logger.error(
				'Outbox rows out of attempts — parked, never resent on their own: read last_error, fix, reset attempts',
				{
					parked: result.pending.parked,
				},
			)
		}
		if (result.failed > 0) {
			throw new Error(
				`${result.failed} outbox event(s) failed to send — they stay in the outbox for the next run`,
			)
		}
	}
}

/**
 * The relay's whole app: the outbox table alone over the project's
 * PostgreSQL, and the bus. `DATABASE_URL` is read when the app boots — on
 * `sst dev` that is after the root `.env` was loaded.
 */
@Module({
	imports: [
		DatabaseModule.register({
			adapter: 'postgresql',
			postgresql: {
				get url(): string {
					const url = process.env[OUTBOX_DATABASE_ENV]
					if (!url) {
						throw new Error(
							`[events] the outbox relay reads the project's database from ${OUTBOX_DATABASE_ENV}, which is not set`,
						)
					}
					return url
				},
			},
			schemaResolver: defineDatabaseSchema((schema) => ({
				...eventOutboxTables(schema),
			})),
		}),
	],
	providers: [
		{
			provide: SERVERLESS_ADAPTER,
			useValue: new AwsServerlessAdapter(),
		},
		ServerlessService,
		...PublisherModule.providers({
			adapter: 'aws',
			project: 'outbox-relay',
		}),
		RelayEventOutboxHandler,
	],
})
export class RelayEventOutboxModule {}
