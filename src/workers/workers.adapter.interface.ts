import type { EnvelopeActor } from '@/contract/actor.js'
import type { EnvelopeTest } from '@/contract/envelope.js'
import type { EventSource } from '@/workers/workers.types.js'

/** A single parsed record from a serverless event. */
export type ParsedRecord = {
	/**
	 * Why the record cannot be handled — set by the adapter when the delivery
	 * itself is malformed. The factory counts it as a failure without calling
	 * the handler, so it is retried and lands in the DLQ.
	 */
	error?: string
	/**
	 * How many times this record has been delivered, this one included.
	 *
	 * `1` on the first delivery. A handler needs it to tell a retry from a first
	 * attempt — to decide whether to give up, escalate, or route to a dead
	 * letter — and without it the last attempt looks exactly like the first.
	 *
	 * Absent when the source does not report it.
	 */
	attempt?: number
	/** Parsed event body/payload. */
	body: unknown
	/**
	 * The published event's name — the EventBridge `detail-type` — for a
	 * record from the bus (`eventbridge`, `eventbridge-sqs`). A multi-event
	 * handler is told which event it got by it.
	 */
	eventName?: string
	/**
	 * Correlation id the publisher travelled with.
	 *
	 * Read off the message rather than generated: the chain crossed a process
	 * boundary here, and a fresh id would break the tie back to the request
	 * that produced the event. Absent when the producer sent none.
	 */
	correlationId?: string
	/**
	 * The actor block the publisher travelled with — who acted in the
	 * operation that published. Handed to an all-events handler; never put in
	 * the handler's context: what the handler publishes in turn is the
	 * system's, tied back by the correlation id.
	 */
	actor?: EnvelopeActor
	/** When the publisher ran `publish()` (ISO 8601), when it said. */
	publishedAt?: string
	/** The test the publisher was in; the record runs inside it. */
	test?: EnvelopeTest
	/** The envelope's actor block was malformed and dropped. */
	actorRejected?: true
	/** Record identifier for partial batch failure reporting (SQS messageId, stream SequenceNumber). */
	recordId?: string
	/**
	 * The EventBridge event id a queued record carries (its envelope's `id`):
	 * the same on every redelivery of the message — what a delivery with no
	 * `identifier` of its own is deduplicated by.
	 */
	deliveryId?: string
}

/** Result of parsing a raw Lambda event. */
export type ParsedEvent = {
	/**
	 * Records are ordered (a stream shard): the factory stops at the first
	 * failure and reports only it, since the source redelivers from there —
	 * running the records after it would apply a later change before an
	 * earlier one of the same key.
	 */
	ordered?: boolean
	/** Parsed records from the event. */
	records: ParsedRecord[]
	/** Agnostic event source that triggered the Lambda. */
	source: EventSource
}

/**
 * Low-level serverless adapter contract.
 *
 * Implement this interface to add a new cloud provider.
 * The built-in implementation is {@link AwsServerlessAdapter}.
 */
export interface ServerlessAdapter {
	/** Parses the raw Lambda event into typed records. Returns `null` if unrecognized. */
	parseEvent(event: unknown): ParsedEvent | null
	/** Formats the response for the Lambda runtime (e.g. batchItemFailures for SQS and streams). */
	formatResponse(source: EventSource, failedRecordIds: string[]): unknown
}
