import {
	type ActorContext,
	actorOfContext,
	type EnvelopeActor,
} from '@/contract/actor.js'
import type { EnvelopeTest } from '@/contract/envelope.js'

/** Opens a context scope around one record. */
export type ServerlessContextRunner = <T>(
	context: {
		attributes?: Record<string, string>
		correlationId?: string
	},
	callback: () => T,
) => T

/**
 * Resolves `runWithContext` from `@turystack/nestjs-context`.
 *
 * Optional peer, imported lazily: a handler app that does not propagate context
 * still works, its records simply run unscoped.
 */
export async function resolveContextRunner(): Promise<
	ServerlessContextRunner | undefined
> {
	try {
		const { runWithContext } = await import('@turystack/nestjs-context')
		return runWithContext as ServerlessContextRunner
	} catch {
		return undefined
	}
}

/** Runs one record inside the test its publisher was in. */
export type TestRunner = <T>(test: EnvelopeTest, callback: () => T) => T

/**
 * Resolves `runInTest` from `@turystack/nestjs-context`, for a record a test
 * published. Without the package the record runs unmarked, like its context.
 */
export async function resolveTestRunner(): Promise<TestRunner | undefined> {
	try {
		const { runInTest } = await import('@turystack/nestjs-context')

		return (test, callback) =>
			runInTest(
				{
					runId: test.run_id,
				},
				callback,
			)
	} catch {
		return undefined
	}
}

/** Reads the test the operation in flight belongs to, when it does. */
export type TestReader = () => EnvelopeTest | undefined

/** Resolves the test reader: what every publish inside a test carries. */
export async function resolveTestReader(): Promise<TestReader | undefined> {
	try {
		const { currentTest } = await import('@turystack/nestjs-context')

		return () => {
			const test = currentTest()

			if (!test) {
				return undefined
			}

			return test.runId === undefined
				? {}
				: {
						run_id: test.runId,
					}
		}
	} catch {
		return undefined
	}
}

/** Reads the correlation id of the operation in flight, when one exists. */
export type CorrelationReader = () => string | undefined

/**
 * Resolves the correlation reader from `@turystack/nestjs-context`.
 *
 * Imported lazily because the package is an optional peer: an application that
 * does not propagate context still publishes, with events that simply carry no
 * correlation id. Resolved once at bootstrap, since `publish()` is synchronous
 * and cannot await an import.
 */
export async function resolveCorrelationReader(): Promise<
	CorrelationReader | undefined
> {
	try {
		const { getCurrentContext } = await import('@turystack/nestjs-context')

		return () => getCurrentContext()?.correlationId
	} catch {
		return undefined
	}
}

/** Reads what the operation in flight says of who acted. */
export type ActorContextReader = () => ActorContext | undefined

/** What a publish reads the time from. */
export type Clock = {
	now(): Date
}

/**
 * Resolves the context reader and the `ClockService` token from
 * `@turystack/nestjs-context`: a payload's `actor` and `occurred_at` come from
 * them, so a test's `fixedClock` fixes the event too. Lazy for the same reason
 * as {@link resolveCorrelationReader}.
 */
export async function resolvePublishOrigin(): Promise<
	| {
			clock: abstract new (...args: never[]) => Clock
			read: ActorContextReader
	  }
	| undefined
> {
	try {
		const { ClockService, getCurrentContext } = await import(
			'@turystack/nestjs-context'
		)

		return {
			clock: ClockService,
			read: () => getCurrentContext() as ActorContext | undefined,
		}
	} catch {
		return undefined
	}
}

/** Reads the actor block of the operation in flight. */
export type ActorReader = () => EnvelopeActor

/**
 * Resolves the actor reader from `@turystack/nestjs-context`: every publish
 * then carries who acted ({@link actorOfContext}) — `system` outside a
 * scope or with no authenticated actor. Lazy for the same reason as
 * {@link resolveCorrelationReader}; without the package an event carries no
 * actor block, and a consumer reads that as `system`.
 */
export async function resolveActorReader(): Promise<ActorReader | undefined> {
	try {
		const { getCurrentContext } = await import('@turystack/nestjs-context')

		return () => actorOfContext(getCurrentContext() as ActorContext | undefined)
	} catch {
		return undefined
	}
}

/**
 * Schedules work after the commit of the transaction in flight: true when it
 * was scheduled, false outside any transaction (the work is then the caller's
 * to run).
 */
export type AfterCommitScheduler = (work: () => void) => boolean

/**
 * Resolves `onAfterCommit` from `@turystack/nestjs-database`.
 *
 * Optional peer, imported lazily: an application with no database publishes
 * at once. With it, a publish inside a `@Transactional()` method waits for the
 * outermost commit and is dropped on a rollback — an event never announces a
 * write that did not happen (`ARC-CON-5`).
 */
export async function resolveAfterCommit(): Promise<
	AfterCommitScheduler | undefined
> {
	try {
		const { onAfterCommit } = await import('@turystack/nestjs-database')

		return onAfterCommit
	} catch {
		return undefined
	}
}

/** What the outbox needs of `@turystack/nestjs-database`, loaded once. */
export type OutboxDatabaseHooks = {
	/** The `DatabaseService` class, looked up in the app by its token. */
	DatabaseService: abstract new (
		...args: never[]
	) => unknown
	isInTestContext: () => boolean
	onAfterCommit: (hook: () => Promise<void> | void) => boolean
	onBeforeCommit: (
		hook: (transaction: unknown) => Promise<void> | void,
	) => boolean
	transactionState: <T>(key: symbol, create: () => T) => T | undefined
}

/**
 * Resolves the transaction hooks the outbox writes through, from
 * `@turystack/nestjs-database`. Optional peer, imported lazily like
 * {@link resolveAfterCommit}: no database, no outbox.
 */
export async function resolveOutboxDatabaseHooks(): Promise<
	OutboxDatabaseHooks | undefined
> {
	try {
		const database = await import('@turystack/nestjs-database')

		return {
			DatabaseService: database.DatabaseService,
			isInTestContext: database.isInTestContext,
			onAfterCommit: database.onAfterCommit,
			onBeforeCommit:
				database.onBeforeCommit as OutboxDatabaseHooks['onBeforeCommit'],
			transactionState: database.transactionState,
		}
	} catch {
		return undefined
	}
}

/** drizzle's `sql` tag, when the app has drizzle (a PostgreSQL database). */
export async function resolveSqlTag(): Promise<
	((strings: TemplateStringsArray, ...values: unknown[]) => unknown) | undefined
> {
	try {
		const { sql } = await import('drizzle-orm')

		return sql as never
	} catch {
		return undefined
	}
}
