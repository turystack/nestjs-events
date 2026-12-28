import { Inject, Injectable } from '@nestjs/common'

import type { ServerlessAdapter } from '@/workers/workers.adapter.interface.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import type { EventSource } from '@/workers/workers.types.js'

/**
 * High-level service for parsing and formatting serverless events.
 *
 * Delegates to the underlying {@link ServerlessAdapter} implementation.
 */
@Injectable()
export class ServerlessService {
	constructor(
		@Inject(SERVERLESS_ADAPTER)
		private readonly _serverlessAdapter: ServerlessAdapter,
	) {}

	/** Parses the raw Lambda event into typed records. */
	parseEvent(event: unknown) {
		return this._serverlessAdapter.parseEvent(event)
	}

	/** Formats the response for the Lambda runtime. */
	formatResponse(source: EventSource, failedRecordIds: string[]) {
		return this._serverlessAdapter.formatResponse(source, failedRecordIds)
	}
}
