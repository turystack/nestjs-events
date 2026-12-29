import {
	type BeforeApplicationShutdown,
	Inject,
	Injectable,
	type OnApplicationShutdown,
	type OnModuleInit,
	Optional,
} from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { LoggerService } from '@turystack/nestjs-logger'

import {
	type ActorContextReader,
	type ActorReader,
	type AfterCommitScheduler,
	type Clock,
	type CorrelationReader,
	type OutboxDatabaseHooks,
	resolveActorReader,
	resolveAfterCommit,
	resolveCorrelationReader,
	resolveOutboxDatabaseHooks,
	resolvePublishOrigin,
	resolveSqlTag,
	resolveTestReader,
	type TestReader,
} from '@/context.js'

import { encodePayload } from '@/contract/envelope.js'
import type { EventContract, PublishInput } from '@/contract/event.js'
import { assertEventFits, eventPayloadOf } from '@/contract/event.payload.js'
import { OUTBOX_EVENT_TABLE } from '@/outbox/outbox.schema.js'
import {
	type OutboxEventInput,
	OutboxStore,
	outboxIdentifierOf,
	type SqlExecutor,
} from '@/outbox/outbox.store.js'
import type {
	LocalReceiver,
	OutgoingPublish,
	PublisherAdapter,
} from '@/publisher/publisher.adapter.interface.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'

/**
 * Fire-and-forget publisher. `publish` validates the payload against the
 * event's schema, enqueues the delivery and returns immediately — domain code
 * never awaits a transport round-trip, and delivery failures are logged, never
 * thrown to the caller. Invalid data is the one thing that does throw.
 *
 * `flush` awaits everything still in flight. App code never calls it: the
 * serverless wrapper flushes before the lambda freezes, and the service
 * flushes itself on application shutdown — in `beforeApplicationShutdown`,
 * which Nest runs after every `onModuleDestroy` and before any provider's
 * `onApplicationShutdown`, where the database ends its pool: the outbox
 * mark after a send still finds the pool open.
 *
 * @example
 * ```ts
 * // packages/events — imported by the producer and the consumer alike
 * export const OrderCreated = defineEvent('order.created', orderSchema)
 *
 * @Injectable()
 * class CreateOrderUseCase {
 *   constructor(
 *     @InjectRepository('order') private readonly order: Repository<'order'>,
 *     private readonly publisher: PublisherService,
 *   ) {}
 *
 *   async execute(input: CreateOrder) {
 *     const order = await this.orderRepository.insert(input)
 *     this.publisherService.publish(OrderCreated, order)
 *     return order
 *   }
 * }
 * ```
 */
/** The key of a transaction's outbox buffer in its scratch space. */
const OUTBOX_QUEUE = Symbol('turystack.events.outbox')

/** The outbox of a publisher on a bus with a PostgreSQL database. */
type PublisherOutbox = {
	database: OutboxDatabaseHooks
	executor: () => SqlExecutor
	store: OutboxStore
}

@Injectable()
export class PublisherService
	implements BeforeApplicationShutdown, OnApplicationShutdown, OnModuleInit
{
	private readonly _logger = new LoggerService('Publisher')
	private readonly _pending = new Set<Promise<void>>()
	private _correlation?: CorrelationReader
	private _actor?: ActorReader
	private _test?: TestReader
	private _context?: ActorContextReader
	private _clock?: Clock
	private _afterCommit?: AfterCommitScheduler
	private _outbox?: PublisherOutbox

	constructor(
		@Inject(PUBLISHER_ADAPTER)
		private readonly _publisherAdapter: PublisherAdapter,
		@Optional()
		@Inject(ModuleRef)
		private readonly _moduleRef?: ModuleRef,
	) {}

	/**
	 * Publishes without waiting: the delivery happens in the background.
	 *
	 * `data` is typed as the schema's **input** (`z.input`). It is parsed
	 * synchronously and the call throws on invalid data, before anything is
	 * sent: a malformed event is a bug in the request that produced it, and
	 * that is where it has to surface.
	 *
	 * Inside a `@Transactional()` method (`@turystack/nestjs-database`) the
	 * event waits for the outermost commit — an orchestrator over several
	 * use-cases publishes nothing until its own transaction commits — and is
	 * dropped on a rollback: an event never announces a write that did not
	 * happen. On a bus with a PostgreSQL database it is also written to the
	 * outbox in that transaction, so a crash after the commit leaves it to the
	 * relay instead of losing it — at least once, deduplicated by every
	 * consumer. Outside any transaction it goes at once.
	 *
	 * What goes out is `data` with only the fields the schema declares, so a
	 * whole row or entity may be passed: what the event does not declare never
	 * leaves. Left out, `actor` (from the operation's context), `occurred_at`
	 * (now) and the `identifier` of an event that declares one are filled in;
	 * passed, they are kept — a webhook's fact happened when the provider says.
	 *
	 * The parse only validates. The values are the caller's: the consumer parses
	 * the same schema on arrival, so sending the output would run a transform
	 * twice — `z.string().transform(Number)` would receive a number the second
	 * time and reject it.
	 *
	 * The payload is serialized via superjson. Beside it the envelope
	 * carries the correlation id, who acted (the actor block, read off the
	 * operation's context — never the caller's to write) and the instant of
	 * this call.
	 *
	 * @throws {z.ZodError} when `data` does not satisfy `event.schema`.
	 * @throws {EventTooLargeError} when the bus would refuse it for its size.
	 */
	publish<E extends EventContract>(event: E, input: PublishInput<E>): void {
		const now = this._clock?.now() ?? new Date()
		const data = eventPayloadOf(event, input, {
			context: this._context?.(),
			now,
		})

		event.schema.parse(data)

		const outgoing: OutgoingPublish = {
			// Read here rather than taken from the caller: the operation already
			// knows its own correlation id, and threading it through publish()
			// would put it in every domain signature.
			correlationId: this._correlation?.(),
			data,
			name: event.name,
			// Read here for the same reason: the authenticated context knows who
			// acted, and a payload that carried it by hand could name anyone.
			...(this._actor && {
				actor: this._actor(),
			}),
			publishedAt: now.toISOString(),
			test: this._test?.(),
		}
		const detail = encodePayload(data, {
			actor: outgoing.actor,
			correlationId: outgoing.correlationId,
			publishedAt: outgoing.publishedAt,
			test: outgoing.test,
		})

		// Here, in the request that made it: after the commit nobody is left to
		// tell, and the relay would resend what the bus refuses every time.
		assertEventFits(event.name, detail)

		// Inside a transaction on a bus, the event becomes a row of the
		// outbox in that same transaction: it exists exactly when the write it
		// announces does, and a crash after the commit leaves it to the relay.
		const outbox = this._outbox
		const outboxed = outbox?.database.transactionState(OUTBOX_QUEUE, () =>
			this._openOutbox(outbox),
		)

		if (outboxed) {
			outboxed.add({
				detail,
				identifier: outboxIdentifierOf(data),
				name: event.name,
				source: this._publisherAdapter.source ?? '',
			})
			return
		}
		// Inside a transaction the event waits for the outermost commit and is
		// dropped on a rollback; outside one it goes now.
		const deferred =
			this._afterCommit?.(() => {
				this._send(outgoing)
			}) ?? false

		if (!deferred) {
			this._send(outgoing)
		}
	}

	/**
	 * Runs `receiver` in this process for every event `names` lists, after the
	 * publish leaves — the commit included. Only the test publisher
	 * (`PublisherTestingModule`) delivers in-process; a running app's bus
	 * answers false, and its events reach the workers.
	 */
	receiveLocally(names: readonly string[], receiver: LocalReceiver): boolean {
		if (!this._publisherAdapter.receiveLocally) {
			return false
		}

		this._publisherAdapter.receiveLocally(names, receiver)

		return true
	}

	private _send(outgoing: OutgoingPublish): void {
		this.track(
			this._publisherAdapter.publish(outgoing).catch((error) => {
				this._logger.error('Publish failed', {
					error: error as Error,
					event: outgoing.name,
				})
			}),
		)
	}

	/**
	 * Has `flush` wait for `work` too: another library's send that nobody
	 * awaits, which would stop half way when the lambda freezes. The caller
	 * handles its failure — `work` never rejects.
	 */
	track(work: Promise<void>): void {
		const delivery = work.finally(() => {
			this._pending.delete(delivery)
		})

		this._pending.add(delivery)
	}

	/**
	 * The outbox of the transaction in flight: the events it buffers are
	 * written on the transaction right before its commit, and sent right
	 * after it — the fast path. A row the send or the mark misses waits for
	 * the relay (`OUTBOX_RESEND_AFTER_SECONDS`).
	 */
	private _openOutbox(outbox: PublisherOutbox): {
		add: (event: OutboxEventInput) => void
	} {
		const pending: OutboxEventInput[] = []
		const written: Awaited<ReturnType<OutboxStore['insert']>> = []
		let scheduled = false
		const isTest = outbox.database.isInTestContext()

		// Drains whatever is pending, then re-arms on the next publish: an event
		// published by a later before-commit hook still lands in the
		// transaction instead of after the insert already ran.
		const schedule = () => {
			scheduled = outbox.database.onBeforeCommit(async (transaction) => {
				while (pending.length > 0) {
					written.push(
						...(await outbox.store.insert(
							transaction as SqlExecutor,
							pending.splice(0),
							isTest,
						)),
					)
				}
				scheduled = false
			})
		}
		outbox.database.onAfterCommit(() => {
			if (written.length > 0) {
				this.track(this._sendOutboxed(outbox, written))
			}
		})

		return {
			add: (event) => {
				pending.push(event)
				if (!scheduled) {
					schedule()
				}
			},
		}
	}

	private async _sendOutboxed(
		outbox: PublisherOutbox,
		rows: Awaited<ReturnType<OutboxStore['insert']>>,
	): Promise<void> {
		const results = await Promise.allSettled(
			rows.map((row) =>
				this._publisherAdapter.publish({
					data: undefined,
					detail: row.detail,
					name: row.name,
					source: row.source,
				}),
			),
		)
		const sent: string[] = []
		for (const [index, result] of results.entries()) {
			if (result.status === 'fulfilled') {
				sent.push(rows[index].outboxEventId)
				continue
			}
			this._logger.error('Publish failed — the outbox relay resends it', {
				error: result.reason as Error,
				event: rows[index].name,
			})
		}
		try {
			await outbox.store.markSent(outbox.executor(), sent)
		} catch (error) {
			this._logger.error(
				'Outbox not marked sent — the relay sends it again, the consumer deduplicates',
				{
					error: error as Error,
				},
			)
		}
	}

	/**
	 * Turns the outbox on when this publisher sends to a bus and the app has
	 * a PostgreSQL `DatabaseModule`: every event published inside a
	 * transaction then rides it. The schema must declare the table
	 * (`eventOutboxTables`) — a database without it refuses to boot rather
	 * than lose events. A DynamoDB database has no outbox: its transactions
	 * keep the after-commit send.
	 */
	private async _resolveOutbox(): Promise<void> {
		const isRemote = !this._publisherAdapter.receiveLocally
		if (!isRemote || !this._moduleRef) {
			return
		}
		const database = await resolveOutboxDatabaseHooks()
		if (!database) {
			return
		}
		let service:
			| {
					hasTable?: (name: string) => boolean
					raw: unknown
			  }
			| undefined
		try {
			service = this._moduleRef.get(database.DatabaseService as never, {
				strict: false,
			})
		} catch {
			return
		}
		if (!service) {
			return
		}
		const isSql =
			typeof (
				service.raw as
					| {
							execute?: unknown
					  }
					| undefined
			)?.execute === 'function'
		if (!isSql) {
			this._logger.warn(
				'No outbox on this database engine: an event published inside a transaction is sent after the commit, and lost if the process dies in between',
			)
			return
		}
		if (!service.hasTable?.(OUTBOX_EVENT_TABLE)) {
			throw new Error(
				`[events] the schema has no ${OUTBOX_EVENT_TABLE} table — spread eventOutboxTables(schema) (@turystack/nestjs-events/outbox) into defineDatabaseSchema and generate the migration: an event published inside a transaction is written there with the write it announces`,
			)
		}
		const sql = await resolveSqlTag()
		if (!sql) {
			throw new Error(
				'[events] the outbox writes through drizzle-orm, which this app does not resolve',
			)
		}
		const raw = service
		this._outbox = {
			database,
			executor: () => raw.raw as SqlExecutor,
			store: new OutboxStore(sql),
		}
	}

	async flush(): Promise<void> {
		do {
			await Promise.allSettled([
				...this._pending,
			])
		} while (this._pending.size > 0)
	}

	async onModuleInit(): Promise<void> {
		this._correlation = await resolveCorrelationReader()
		this._actor = await resolveActorReader()
		this._test = await resolveTestReader()
		this._afterCommit = await resolveAfterCommit()
		await this._resolveOrigin()
		await this._resolveOutbox()
	}

	/** The app's own `ClockService` when it has one, the runtime's otherwise. */
	private async _resolveOrigin(): Promise<void> {
		const origin = await resolvePublishOrigin()

		if (!origin) {
			return
		}

		this._context = origin.read

		try {
			this._clock = this._moduleRef?.get(origin.clock as never, {
				strict: false,
			})
		} catch {
			this._clock = undefined
		}
	}

	async beforeApplicationShutdown(): Promise<void> {
		await this.flush()
	}

	/** Sends what another provider published during the shutdown itself. */
	async onApplicationShutdown(): Promise<void> {
		await this.flush()
	}
}
