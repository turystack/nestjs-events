import superjson from 'superjson'

import { type EnvelopeActor, readEnvelopeActor } from '@/contract/actor.js'

/** The test an operation belongs to, as the envelope carries it. */
export type EnvelopeTest = {
	run_id?: string
}

/**
 * The wire format, both directions: {@link encodePayload} is what the
 * publisher sends, {@link decodePayload} what a worker reads back. One file,
 * so the two can never drift apart.
 *
 * Two layers, in this order:
 *
 * 1. **superjson** — the publisher serializes with it so a
 *    `Date`, `Map` or `Set` survives the trip. Reading the body with a plain
 *    `JSON.parse` hands the handler superjson's own wrapper (`{ json, meta }`)
 *    instead of the payload, and every non-JSON type arrives as a string.
 * 2. **the turystack envelope** — carries the correlation id, the actor
 *    block and the publish instant beside the data, because no transport
 *    offers a metadata field that works everywhere.
 *
 * Both are detected by shape, so a payload the publisher did not write — a
 * schedule's — passes through untouched.
 */

/** What superjson.serialize produces. */
type SuperjsonShape = {
	json: unknown
	meta?: unknown
}

/**
 * Recognises superjson output.
 *
 * Deliberately strict about the key set: an application payload with its own
 * `json` field must not be mistaken for a wrapper and unwrapped into it.
 */
function isSuperjson(value: unknown): value is SuperjsonShape {
	if (!value || typeof value !== 'object') {
		return false
	}

	const isArray = Array.isArray(value)

	if (isArray) {
		return false
	}

	const keys = Object.keys(value)
	const hasJson = keys.includes('json')

	if (!hasJson) {
		return false
	}

	return keys.every((key) => key === 'json' || key === 'meta')
}

/**
 * The shape that travels on the wire.
 *
 * A correlation id has to cross the process boundary, or the consumer's logs
 * cannot tie back to the request that produced the event. EventBridge offers
 * no metadata field that survives to every target, so the id rides inside
 * the payload, and the payload gets a wrapper to keep it separate from the
 * application's own fields.
 *
 * `version` tells one shape of this envelope from the next without guessing.
 * It is `2` since the keys became snake_case, like every key on the wire
 * (`correlationId` → `correlation_id`). There is no reader for an older
 * version: {@link decodePayload} refuses any `version` but {@link ENVELOPE_VERSION},
 * so a publisher and a worker built from different versions fail loudly
 * instead of losing the correlation id.
 */
export type PublishEnvelope<T = unknown> = {
	turystack: {
		/** Envelope version. */
		version: typeof ENVELOPE_VERSION
		/** Correlation id of the operation that published, when there was one. */
		correlation_id?: string
		/**
		 * Who acted in the operation that published ({@link EnvelopeActor}),
		 * read off its context by the publisher. Optional and additive: an
		 * envelope without it is still version 2, and a reader that does not
		 * know it ignores it.
		 */
		actor?: EnvelopeActor
		/** When `publish()` ran, by the producer's clock (ISO 8601). Optional, additive. */
		published_at?: string
		/**
		 * The operation that published belongs to a test: the worker runs the
		 * record inside it. Absent for everything else. Optional, additive.
		 */
		test?: EnvelopeTest
	}
	/** Exactly what the application passed as `data`. */
	data: T
}

/** What rides beside the data, besides the version. */
export type EnvelopeMeta = {
	actor?: EnvelopeActor
	correlationId?: string
	/** ISO 8601. */
	publishedAt?: string
	test?: EnvelopeTest
}

/** The envelope version this package writes and the only one it reads. */
export const ENVELOPE_VERSION = 2

/**
 * Wraps a payload for delivery. The second argument is the correlation id
 * (the original signature) or the whole {@link EnvelopeMeta}.
 */
export function wrapEnvelope<T>(
	data: T,
	meta?: string | EnvelopeMeta,
): PublishEnvelope<T> {
	const { actor, correlationId, publishedAt, test } =
		typeof meta === 'string'
			? {
					correlationId: meta,
				}
			: (meta ?? {})

	return {
		data,
		turystack: {
			...(correlationId && {
				correlation_id: correlationId,
			}),
			...(actor && {
				actor,
			}),
			...(publishedAt && {
				published_at: publishedAt,
			}),
			...(test && {
				test,
			}),
			version: ENVELOPE_VERSION,
		},
	}
}

/**
 * The version of an envelope written by {@link wrapEnvelope}, of this or any
 * other version; `undefined` for anything else.
 *
 * Checks the whole shape rather than the key alone — `data` and `turystack`
 * and nothing more, `turystack` holding a numeric `version` — so an application
 * payload that happens to carry a `turystack` field is not mistaken for a
 * wrapper.
 */
function envelopeVersionOf(value: unknown): number | undefined {
	if (!value || typeof value !== 'object') {
		return undefined
	}

	const isArray = Array.isArray(value)

	if (isArray) {
		return undefined
	}

	const keys = Object.keys(value)
	const hasTurystack = keys.includes('turystack')

	if (!hasTurystack) {
		return undefined
	}

	const onlyEnvelopeKeys = keys.every(
		(key) => key === 'turystack' || key === 'data',
	)

	if (!onlyEnvelopeKeys) {
		return undefined
	}

	const meta = (
		value as {
			turystack?: unknown
		}
	).turystack

	if (!meta || typeof meta !== 'object') {
		return undefined
	}

	const metaIsArray = Array.isArray(meta)

	if (metaIsArray) {
		return undefined
	}

	const { version } = meta as {
		version?: unknown
	}

	return typeof version === 'number' ? version : undefined
}

/**
 * What goes on the wire for one publish: the envelope, serialized with
 * superjson so a `Date`, `Map` or `bigint` arrives as itself.
 * {@link decodePayload} is its exact inverse.
 */
export function encodePayload(
	data: unknown,
	meta?: string | EnvelopeMeta,
): string {
	return superjson.stringify(wrapEnvelope(data, meta))
}

export type DecodedPayload = {
	/** The payload as the publisher passed it to `publish(event, data)`. */
	body: unknown
	/** Correlation id the publisher travelled with, when it sent one. */
	correlationId?: string
	/**
	 * The actor block the publisher travelled with — absent when it sent
	 * none (an older publisher, an app without `@turystack/nestjs-context`)
	 * or a malformed one.
	 */
	actor?: EnvelopeActor
	/** When the publisher ran `publish()`, when it said (ISO 8601). */
	publishedAt?: string
	/** The test the publisher was in, when it was in one. */
	test?: EnvelopeTest
	/**
	 * The envelope carried an actor block and it was refused — malformed or
	 * inconsistent. The record reads as having none; a consumer that records
	 * who acted (the audit trail) says so in its log instead of writing a
	 * person's action as the system's in silence.
	 */
	actorRejected?: true
	/**
	 * Why the payload cannot be handled: an envelope of a version this
	 * package does not read. The worker counts it as a failure without
	 * calling the handler.
	 */
	error?: string
}

/** A `test` that is no object is no mark: only the publisher writes it. */
function readEnvelopeTest(value: unknown): EnvelopeTest | undefined {
	if (typeof value !== 'object' || value === null) {
		return undefined
	}

	const { run_id: runId } = value as {
		run_id?: unknown
	}

	return typeof runId === 'string' && runId !== ''
		? {
				run_id: runId,
			}
		: {}
}

/** Peels both layers off a value already parsed out of its transport envelope. */
export function decodePayload(value: unknown): DecodedPayload {
	const isSuperjsonValue = isSuperjson(value)
	const deserialized = isSuperjsonValue
		? superjson.deserialize(value as never)
		: value

	const version = envelopeVersionOf(deserialized)

	if (version === undefined) {
		return {
			body: deserialized,
		}
	}

	if (version !== ENVELOPE_VERSION) {
		return {
			body: deserialized,
			error: `turystack envelope version ${version} is not supported: this worker reads version ${ENVELOPE_VERSION} — publish and consume with the same @turystack/nestjs-events`,
		}
	}

	const envelope = deserialized as PublishEnvelope
	const {
		actor: rawActor,
		correlation_id: correlationId,
		published_at: publishedAt,
		test: rawTest,
	} = envelope.turystack
	const test = readEnvelopeTest(rawTest)
	const actor = readEnvelopeActor(rawActor)

	return {
		body: envelope.data,
		...(typeof correlationId === 'string' && {
			correlationId,
		}),
		...(actor && {
			actor,
		}),
		...(rawActor !== undefined &&
			!actor && {
				actorRejected: true as const,
			}),
		...(typeof publishedAt === 'string' &&
			publishedAt !== '' && {
				publishedAt,
			}),
		...(test && {
			test,
		}),
	}
}
