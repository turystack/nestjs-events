import 'reflect-metadata'

import { Transactional } from '@turystack/nestjs-database'
import { passThroughTransactions } from '@turystack/nestjs-database/testing'
import { beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import { MemoryPublisherAdapter } from '@/publisher/memory/memory.adapter.js'
import { PublisherService } from '@/publisher/publisher.service.js'

const NoteCreated = defineEvent(
	'note.created',
	z.object({
		identifier: z.string(),
	}),
)

class CreateNoteUseCase {
	constructor(
		private readonly publisherService: PublisherService,
		private readonly published: string[][],
		private readonly adapter: MemoryPublisherAdapter,
	) {}

	@Transactional()
	async execute(identifier: string): Promise<void> {
		this.publisherService.publish(NoteCreated, {
			identifier,
		})
		this.published.push(this.adapter.records.map((record) => record.name))
	}
}

class CreateNotesOrchestrator {
	constructor(
		private readonly createNoteUseCase: CreateNoteUseCase,
		private readonly seen: string[][],
		private readonly adapter: MemoryPublisherAdapter,
	) {}

	@Transactional()
	async execute(identifiers: string[], refuse: boolean): Promise<void> {
		for (const identifier of identifiers) {
			await this.createNoteUseCase.execute(identifier)
		}

		this.seen.push(this.adapter.records.map((record) => record.name))

		if (refuse) {
			throw new Error('refused')
		}
	}
}

async function publisher() {
	const adapter = new MemoryPublisherAdapter()
	const publisherService = new PublisherService(adapter)

	await publisherService.onModuleInit()

	const insideUseCase: string[][] = []
	const insideOrchestrator: string[][] = []
	const createNoteUseCase = new CreateNoteUseCase(
		publisherService,
		insideUseCase,
		adapter,
	)

	return {
		adapter,
		createNotesOrchestrator: new CreateNotesOrchestrator(
			createNoteUseCase,
			insideOrchestrator,
			adapter,
		),
		createNoteUseCase,
		insideOrchestrator,
		insideUseCase,
		publisherService,
	}
}

describe('PublisherService, inside transactions', () => {
	beforeAll(() => {
		passThroughTransactions()
	})

	it('publishes at once outside any transaction', async () => {
		const { adapter, publisherService } = await publisher()

		publisherService.publish(NoteCreated, {
			identifier: 'n-1',
		})
		await publisherService.flush()

		expect(adapter.records.map((record) => record.data)).toEqual([
			{
				identifier: 'n-1',
			},
		])
	})

	it('publishes after the commit of a use-case, never inside it', async () => {
		const { adapter, createNoteUseCase, insideUseCase, publisherService } =
			await publisher()

		await createNoteUseCase.execute('n-1')
		await publisherService.flush()

		expect(insideUseCase).toEqual([
			[],
		])
		expect(adapter.records.map((record) => record.name)).toEqual([
			'note.created',
		])
	})

	it('holds every event of the use-cases an orchestrator wraps until the outermost commit', async () => {
		const {
			adapter,
			createNotesOrchestrator,
			insideOrchestrator,
			insideUseCase,
			publisherService,
		} = await publisher()

		await createNotesOrchestrator.execute(
			[
				'n-1',
				'n-2',
			],
			false,
		)
		await publisherService.flush()

		expect(insideUseCase).toEqual([
			[],
			[],
		])
		expect(insideOrchestrator).toEqual([
			[],
		])
		expect(adapter.records.map((record) => record.data)).toEqual([
			{
				identifier: 'n-1',
			},
			{
				identifier: 'n-2',
			},
		])
	})

	it('publishes nothing when the outermost transaction rolls back', async () => {
		const { adapter, createNotesOrchestrator, publisherService } =
			await publisher()

		await expect(
			createNotesOrchestrator.execute(
				[
					'n-1',
					'n-2',
				],
				true,
			),
		).rejects.toThrow('refused')
		await publisherService.flush()

		expect(adapter.records).toEqual([])
	})
})
