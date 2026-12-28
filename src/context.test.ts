import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => {
	vi.doUnmock('@turystack/nestjs-context')
	vi.doUnmock('@turystack/nestjs-database')
	vi.doUnmock('drizzle-orm')
	vi.resetModules()
})

const missing = () => {
	throw new Error('Cannot find package')
}

describe('context resolvers', () => {
	it('resolve the runner and the correlation reader from @turystack/nestjs-context', async () => {
		const { resolveContextRunner, resolveCorrelationReader } = await import(
			'@/context.js'
		)

		const run = await resolveContextRunner()
		const read = await resolveCorrelationReader()

		expect(run).toBeTypeOf('function')
		expect(read).toBeTypeOf('function')
		expect(
			run?.(
				{
					correlationId: 'corr-1',
				},
				() => read?.(),
			),
		).toBe('corr-1')
		expect(read?.()).toBeUndefined()
	})

	it('resolve who acts and the clock of the operation in flight', async () => {
		const { resolveActorReader, resolveContextRunner, resolvePublishOrigin } =
			await import('@/context.js')
		const { ClockService } = await import('@turystack/nestjs-context')

		const run = await resolveContextRunner()
		const readActor = await resolveActorReader()
		const origin = await resolvePublishOrigin()
		const context = {
			correlationId: 'corr-1',
		}

		expect(origin?.clock).toBe(ClockService)
		expect(origin?.read()).toBeUndefined()
		expect(run?.(context, () => origin?.read())).toMatchObject(context)
		expect(readActor?.()).toMatchObject({
			actor_kind: 'system',
		})
	})

	it('resolve to undefined when @turystack/nestjs-context is missing', async () => {
		vi.doMock('@turystack/nestjs-context', missing)
		const {
			resolveActorReader,
			resolveContextRunner,
			resolveCorrelationReader,
			resolvePublishOrigin,
		} = await import('@/context.js')

		expect(await resolveActorReader()).toBeUndefined()
		expect(await resolveContextRunner()).toBeUndefined()
		expect(await resolveCorrelationReader()).toBeUndefined()
		expect(await resolvePublishOrigin()).toBeUndefined()
	})
})

describe('database resolvers', () => {
	it('resolve the transaction hooks and the sql tag of the app’s own database library', async () => {
		const database = await import('@turystack/nestjs-database')
		const { sql } = await import('drizzle-orm')
		const { resolveAfterCommit, resolveOutboxDatabaseHooks, resolveSqlTag } =
			await import('@/context.js')

		expect(await resolveAfterCommit()).toBe(database.onAfterCommit)
		expect(await resolveOutboxDatabaseHooks()).toEqual({
			DatabaseService: database.DatabaseService,
			isInTestContext: database.isInTestContext,
			onAfterCommit: database.onAfterCommit,
			onBeforeCommit: database.onBeforeCommit,
			transactionState: database.transactionState,
		})
		expect(await resolveSqlTag()).toBe(sql)
	})

	it('resolve to undefined when the app has no database', async () => {
		vi.doMock('@turystack/nestjs-database', missing)
		vi.doMock('drizzle-orm', missing)
		const { resolveAfterCommit, resolveOutboxDatabaseHooks, resolveSqlTag } =
			await import('@/context.js')

		expect(await resolveAfterCommit()).toBeUndefined()
		expect(await resolveOutboxDatabaseHooks()).toBeUndefined()
		expect(await resolveSqlTag()).toBeUndefined()
	})
})
