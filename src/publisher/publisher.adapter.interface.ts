import type { EnvelopeActor } from '@/contract/actor.js'
import type { EnvelopeTest } from '@/contract/envelope.js'

/**
 * A publish as the transport sees it.
 *
 * The application calls `publish(event, data)`; this is what survives the
 * trip — the event name, the caller's payload, and the correlation id the caller
 * never has to pass by hand.
 */
export type OutgoingPublish = {
	/** The EventBridge `DetailType`. */
	name: string
	data: unknown
	/** Correlation id of the operation that published, when there was one. */
	correlationId?: string
	/** Who acted in the operation that published, off its context. */
	actor?: EnvelopeActor
	/** When `publish()` ran (ISO 8601). */
	publishedAt?: string
	/** The test the operation that published belongs to. */
	test?: EnvelopeTest
	/**
	 * The payload already on the wire — what the outbox stored at the
	 * commit. Sent as is instead of encoding `data`, so a resend is byte for
	 * byte the first send.
	 */
	detail?: string
	/** The `Source` the outbox stored with the row; the adapter's own otherwise. */
	source?: string
}

export interface PublisherAdapter {
	publish(input: OutgoingPublish): Promise<void>
	/** The `Source` this adapter publishes with, when it has one (the bus). */
	readonly source?: string
	/**
	 * Registers a reaction that runs in this process. Only the test adapter
	 * has it (`memory`, behind `PublisherTestingModule`): a test runs the
	 * flow without a bus. A running app's bus delivers to the workers.
	 */
	receiveLocally?(names: readonly string[], receiver: LocalReceiver): void
}

/** What an event delivered in-process receives: its name and its payload. */
export type LocalEnvelope = {
	data: unknown
	name: string
}

/** A reaction that runs in the publishing process, for the events it names. */
export type LocalReceiver = (
	envelope: LocalEnvelope,
) => Promise<unknown> | unknown
