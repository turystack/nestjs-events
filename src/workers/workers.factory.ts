import { NestFactory } from '@nestjs/core'
import { LoggerService } from '@turystack/nestjs-logger'

import {
	resolveContextRunner,
	resolveTestRunner,
	type ServerlessContextRunner,
	type TestRunner,
} from '@/context.js'

import { PublisherService } from '@/publisher/publisher.service.js'
import { toTableChange } from '@/workers/stream/stream.change.js'
import type { TableRecord } from '@/workers/stream/stream.types.js'
import type { ParsedRecord } from '@/workers/workers.adapter.interface.js'
import {
	type Deduplicator,
	deduplicationKeyOf,
	deduplicationLeaseOf,
	resolveDeduplicator,
} from '@/workers/workers.deduplication.js'
import { loadLiveEnvironment } from '@/workers/workers.live.js'
import { loadSecretEnvironment } from '@/workers/workers.secrets.js'
import { ServerlessService } from '@/workers/workers.service.js'
import { canonicalSource } from '@/workers/workers.source.js'
import type {
	DeliveredEvent,
	EventEnvelope,
	EventHandler,
	HandlerMetadata,
} from '@/workers/workers.types.js'
import { getHandlerMetadata, getHandlers } from '@/workers/workers.utils.js'
import { matchesWhere, WHERE_SKIPPED_METRIC } from '@/workers/workers.where.js'

/** Used when the context package is absent: runs the record unwrapped. */
const passthrough: ServerlessContextRunner = (_context, callback) => callback()

/** Used when the context package is absent: runs the record unmarked. */
const unmarked: TestRunner = (_test, callback) => callback()

/** Marks a stream record the handler does not receive (an update of no declared field). */
const SKIP = Symbol('skip')

/**
 * What `execute` receives for one record: the table change for a stream
 * record, otherwise the body parsed by the handler's schema — the one of
 * `{ schema }`, of `{ event }`, or of the event a `{ events }` record names.
 */
function payloadOf(
	metadata: HandlerMetadata,
	source: string,
	record: ParsedRecord,
): unknown {
	const { body, eventName } = record
	// a custom adapter may still name the stream in the deprecated uppercase
	if (canonicalSource(source) === 'dynamodb-stream') {
		if (!metadata.table) {
			throw new Error(
				`A dynamodb-stream record reached a @Handler('${metadata.source}') — only a handler with { table } reads a stream`,
			)
		}
		return toTableChange(metadata.table, body as TableRecord) ?? SKIP
	}
	if (metadata.allEvents) {
		return deliveredEventOf(record)
	}
	if (metadata.eventSchemas) {
		return receivedEventOf(metadata.eventSchemas, body, eventName)
	}
	return metadata.schema ? metadata.schema.parse(body) : body
}

/** What the publisher sent beside the payload. */
function envelopeOf(record: ParsedRecord): EventEnvelope {
	return {
		...(record.correlationId !== undefined && {
			correlation_id: record.correlationId,
		}),
		...(record.actor && {
			actor: record.actor,
		}),
		...(record.actorRejected && {
			actor_rejected: true as const,
		}),
		...(record.publishedAt !== undefined && {
			published_at: record.publishedAt,
		}),
	}
}

/**
 * What an all-events handler receives: the event's name, its payload as
 * published, and what the envelope carried beside it. No schema is known
 * here, so nothing is checked: the handler decides what it handles. A
 * record without a name is no published event — a failure, retried and
 * parked in the DLQ.
 */
function deliveredEventOf(record: ParsedRecord): DeliveredEvent {
	if (record.eventName === undefined || record.eventName === '') {
		throw new Error(
			'A record without a detail-type reached an { allEvents } handler — only events published on the bus carry one',
		)
	}
	return {
		...envelopeOf(record),
		data: record.body,
		name: record.eventName,
	}
}

/**
 * What a multi-event handler receives: `{ name, data }`, `data` the payload
 * parsed by the schema of the event `name` names — the handler takes it as
 * it is, each transform run once, here. A payload that fails it, or an event
 * that is none of the handler's, fails the record: retried, then the DLQ.
 */
function receivedEventOf(
	schemas: ReadonlyMap<
		string,
		{
			safeParse(value: unknown): {
				data?: unknown
				error?: unknown
				success: boolean
			}
		}
	>,
	body: unknown,
	eventName: string | undefined,
) {
	const schema = eventName === undefined ? undefined : schemas.get(eventName)
	if (!schema || eventName === undefined) {
		throw new Error(
			`Event '${eventName ?? '(no detail-type)'}' is none of this handler's — it takes ${[
				...schemas.keys(),
			].join(', ')}; the bus rule and the @Handler drifted apart`,
		)
	}
	const result = schema.safeParse(body)
	if (!result.success) {
		throw new Error(
			`Event '${eventName}' does not match its schema: ${String(result.error)}`,
		)
	}
	return {
		data: result.data,
		name: eventName,
	}
}

/**
 * Serverless application factory.
 *
 * Returns a serverless handler function synchronously — no top-level await.
 * The NestJS application context is bootstrapped lazily on the first
 * invocation (cold start) and reused for every invocation after that.
 *
 * @example
 * ```ts
 * import { Serverless } from '@turystack/nestjs-events/workers'
 * import { AppModule } from './app.module'
 *
 * export const handler = Serverless.create(AppModule)
 * ```
 */
export const Serverless = {
	create(module: new (...args: unknown[]) => unknown) {
		const logger = new LoggerService('Serverless')

		const bootstrap = async () => {
			// `sst dev`: the handler runs here and reads the root `.env`
			const liveEnvironment = loadLiveEnvironment()
			if (liveEnvironment) {
				logger.info('Live: read the root .env', {
					file: liveEnvironment,
				})
			}
			// before Nest: the modules read process.env when they are created
			await loadSecretEnvironment()
			// abortOnError: false — Nest's default exits the process on a boot
			// error. A lambda must reject the invocation instead, so Lambda reports
			// the error and the next invocation boots again.
			const app = await NestFactory.createApplicationContext(module, {
				abortOnError: false,
			})
			const serverlessService = app.get(ServerlessService)

			await app.init()

			const handlers = getHandlers()

			if (handlers.length !== 1) {
				throw new Error(
					`Expected exactly 1 @Handler(), found ${handlers.length}`,
				)
			}

			const HandlerClass = handlers[0]
			const metadata = getHandlerMetadata(HandlerClass)

			if (!metadata) {
				throw new Error(`Missing metadata for @Handler() ${HandlerClass.name}`)
			}
			const instance = app.get(HandlerClass) as EventHandler

			// WorkersModule registers the publisher: its pending fire-and-forget
			// deliveries are flushed before the lambda freezes.
			let flushPublisher: (() => Promise<void>) | undefined
			try {
				const publisher = app.get(PublisherService, {
					strict: false,
				})
				flushPublisher = () => publisher.flush()
			} catch {
				// a module without WorkersModule has no publisher to flush
				flushPublisher = undefined
			}

			// Every delivery runs once per key unless the handler said why not
			// (ARC-IDM-1): the bus, the queue and the outbox relay all deliver at
			// least once.
			const deduplicator: Deduplicator | undefined = metadata.deduplication
				? undefined
				: await resolveDeduplicator()

			logger.info('Handler registered', {
				deduplication:
					deduplicator?.store ??
					`off — ${metadata.deduplication?.disabled ?? ''}`,
				handler: HandlerClass.name,
				source: metadata.source,
			})

			return {
				deduplicator,
				flushPublisher,
				handlerName: HandlerClass.name,
				instance,
				metadata,
				serverlessService,
			}
		}

		let runtime: ReturnType<typeof bootstrap> | undefined
		let runInContext: ServerlessContextRunner | undefined
		let runInTest: TestRunner | undefined

		return async (event: unknown, context: unknown): Promise<unknown> => {
			runtime ??= bootstrap().catch((error) => {
				runtime = undefined
				throw error
			})
			const {
				deduplicator,
				flushPublisher,
				handlerName,
				instance,
				metadata,
				serverlessService,
			} = await runtime

			const parsed = serverlessService.parseEvent(event)

			if (!parsed) {
				logger.warn('Unrecognized event', {
					event,
				})
				return
			}

			const failedRecordIds: string[] = []
			let failures = 0

			runInContext ??= (await resolveContextRunner()) ?? passthrough
			runInTest ??= (await resolveTestRunner()) ?? unmarked
			const openContext = runInContext
			const openTest = runInTest

			for (const record of parsed.records) {
				try {
					if (record.error) {
						throw new Error(record.error)
					}
					// The bus rule carries the filter, so a record that does not
					// match reached the function some other way — a DLQ redrive, a
					// direct invocation. It is not the handler's: skipped, not failed.
					if (metadata.where && !matchesWhere(metadata.where, record.body)) {
						logger.warn('Record does not match the handler filter — skipped', {
							event: record.eventName,
							handler: handlerName,
							// fixed name and level: what an alarm's metric filter matches
							metric: WHERE_SKIPPED_METRIC,
							record_id: record.recordId,
							where: metadata.where,
						})
						continue
					}
					const payload = payloadOf(metadata, parsed.source, record)
					if (payload === SKIP) {
						continue
					}

					// Each record is its own operation, and it inherits the id the
					// publisher travelled with — the chain crossed a process boundary,
					// so generating a new one here would break it.
					const operation = {
						attributes: {
							handler: handlerName,
							// Rides along on every log line of this record, so a
							// failure on the fifth delivery is distinguishable from
							// one on the first without any extra plumbing.
							...(record.attempt !== undefined && {
								attempt: String(record.attempt),
							}),
						},
						// Read off the publisher's envelope: the chain crossed a
						// process boundary, and a fresh id would break it. What
						// the handler publishes inherits it — and no actor: a
						// write derived from another is the system's, tied back
						// to the person's by this id.
						correlationId: record.correlationId,
					}
					const work = async () => {
						const execute = () => instance.execute(payload, envelopeOf(record))
						const key =
							deduplicator &&
							deduplicationKeyOf({
								// The function's name, stable across deploys
								// (`<stage>-<project>-<dom>-<handler>-fn`); a bundler may
								// rename the class.
								handler: process.env.AWS_LAMBDA_FUNCTION_NAME || handlerName,
								metadata,
								record,
								source: canonicalSource(parsed.source),
							})
						if (!deduplicator || !key) {
							if (deduplicator) {
								logger.warn('Record has no deduplication key — ran as is', {
									handler: handlerName,
									record_id: record.recordId,
								})
							}
							return execute()
						}
						const ran = await deduplicator.run(
							key,
							execute,
							deduplicationLeaseOf(context),
						)
						if (!ran) {
							logger.info('Duplicate delivery skipped', {
								handler: handlerName,
								key,
								record_id: record.recordId,
							})
						}
					}
					const inContext = () => openContext(operation, work)

					// What a test published stays the test's here: the handler
					// writes test rows and reads them, as the request did.
					await (record.test ? openTest(record.test, inContext) : inContext())
				} catch (error) {
					// O corpo vai inteiro: sem ele, a falha não diz de qual fato era
					// (ids do evento, organização) e não dá para reproduzir.
					logger.error('Record processing failed', {
						body: record.body,
						delivery_id: record.deliveryId,
						error: error as Error,
						event: record.eventName,
						handler: handlerName,
						record_id: record.recordId,
					})
					failures += 1
					if (record.recordId) {
						failedRecordIds.push(record.recordId)
					}
					// the source redelivers from this record: running the ones after
					// it would apply a later change of a key before this earlier one
					if (parsed.ordered) {
						break
					}
				}
			}

			await flushPublisher?.()

			const response = serverlessService.formatResponse(
				parsed.source,
				failedRecordIds,
			)

			// A source that cannot report partial failures (a direct EventBridge
			// rule, Scheduler) only learns about one from a failed invocation. Returning
			// normally would mark the event delivered: no retry, and a broken
			// nightly job reporting success.
			if (failures > 0 && response === undefined) {
				throw new Error(
					`${failures} of ${parsed.records.length} record(s) failed in ${handlerName}`,
				)
			}

			return response
		}
	},
}
