import { Test } from '@nestjs/testing'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ServerlessAdapter } from '@/workers/workers.adapter.interface.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import { ServerlessService } from '@/workers/workers.service.js'

describe('ServerlessService', () => {
	let service: ServerlessService
	let adapter: ServerlessAdapter

	beforeEach(async () => {
		const mockAdapter: ServerlessAdapter = {
			formatResponse: vi.fn(),
			parseEvent: vi.fn(),
		}

		const module = await Test.createTestingModule({
			providers: [
				ServerlessService,
				{
					provide: SERVERLESS_ADAPTER,
					useValue: mockAdapter,
				},
			],
		}).compile()

		service = module.get(ServerlessService)
		adapter = module.get(SERVERLESS_ADAPTER)
	})

	it('should delegate parseEvent to adapter', () => {
		const event = {
			Records: [],
		}

		service.parseEvent(event)

		expect(adapter.parseEvent).toHaveBeenCalledWith(event)
	})

	it('should delegate formatResponse to adapter', () => {
		service.formatResponse('eventbridge-sqs', [
			'msg-1',
		])

		expect(adapter.formatResponse).toHaveBeenCalledWith('eventbridge-sqs', [
			'msg-1',
		])
	})
})
