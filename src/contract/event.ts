import type { z } from 'zod'

import { recordEventArchitecture } from '@/contract/event.registry.js'
import type { EventIdentifierPart } from '@/contract/event-identifier.js'

/**
 * The contract of one event: the name it travels under and the schema its
 * payload must satisfy.
 *
 * The one thing the API (which publishes) and the workers (which consume)
 * share: both import the same constant, so a renamed or reshaped event breaks
 * the build of both sides instead of silently never firing.
 */
export type EventContract<
	N extends string = string,
	S extends z.ZodType = z.ZodType,
> = Readonly<{
	/** The EventBridge `DetailType`. */
	name: N
	schema: S
	/** Derives the payload's `identifier` when the publisher is not given one. */
	identifier?: (fact: never) => EventIdentifierParts
}>

/** What `eventIdentifier` joins: at least one value the fact holds. */
export type EventIdentifierParts = readonly [
	EventIdentifierPart,
	...EventIdentifierPart[],
]

/** An event that declares how its `identifier` derives from the fact. */
export type IdentifiedEventContract<
	N extends string = string,
	S extends z.ZodType = z.ZodType,
> = EventContract<N, S> &
	Readonly<{
		identifier: (fact: EventFact<S>) => EventIdentifierParts
	}>

type Distribute<T, K extends PropertyKey> = T extends unknown
	? Omit<T, K>
	: never

type ValueAt<T, K extends PropertyKey> = T extends unknown
	? K extends keyof T
		? T[K]
		: never
	: never

/**
 * A field that takes anything and validates it (`PrefixedIdSchema`, whose
 * input is `unknown`) reads as what it validates to: the publisher refuses any
 * other value before the event leaves, and coerces a `z.coerce` field before
 * the identifier is built.
 */
type Known<I, O> = I extends unknown
	? {
			[K in keyof I]: unknown extends I[K] ? ValueAt<O, K> : I[K]
		}
	: never

/**
 * The fact an `identifier` derives from: the payload without the two fields
 * that are not the fact's own — the identifier itself, and `occurred_at`, which
 * the publisher fills from its clock.
 */
export type EventFact<S extends z.ZodType> = Distribute<
	Known<z.input<S>, z.output<S>>,
	'identifier' | 'occurred_at'
>

export type EventOptions<S extends z.ZodType> = {
	/** `(fact) => [fact.invoice_id, 'paid']`: joined by `eventIdentifier`. */
	identifier: (fact: EventFact<S>) => EventIdentifierParts
}

/** The fields the publisher fills when the caller leaves them out. */
type FilledKeys<E extends EventContract, I> =
	| (I extends {
			actor: {
				kind: unknown
			}
	  }
			? 'actor'
			: never)
	| (I extends {
			occurred_at: infer T
	  }
			? [
					T,
				] extends [
					number,
				]
				? never
				: 'occurred_at'
			: never)
	| (E extends {
			identifier: (...arguments_: never[]) => unknown
	  }
			? 'identifier'
			: never)

type Fillable<I, K extends PropertyKey> = [
	Extract<keyof I, K>,
] extends [
	never,
]
	? I
	: Omit<I, K> & Partial<Pick<I, Extract<keyof I, K>>>

type PublishInputOf<E extends EventContract, I> = I extends unknown
	? Fillable<I, FilledKeys<E, I>>
	: never

/**
 * What `publish` takes for an event: its schema's input (`z.input`), where
 * `actor`, `occurred_at` and a declared `identifier` may be left out.
 */
export type PublishInput<E extends EventContract> = PublishInputOf<
	E,
	z.input<E['schema']>
>

/** The payload a consumer receives: the schema's output type. */
export type EventPayload<E extends EventContract> = z.infer<E['schema']>

/**
 * Declares an event once, in a module both the producer and the consumer
 * import, so the two cannot disagree about its name or its payload.
 *
 * @example
 * ```ts
 * // packages/events/src/subscription-created.ts
 * export const SubscriptionCreated = defineEvent(
 *   'subscription.created',
 *   z.object({ identifier: z.string(), plan: z.string() }),
 * )
 *
 * this.publisher.publish(SubscriptionCreated, { identifier, plan })
 * ```
 *
 * With `identifier`, the event says once what makes its fact unique and no
 * publish repeats it:
 *
 * ```ts
 * export const InvoicePaid = defineEvent('billing.invoice_paid', schema, {
 *   identifier: (fact) => [fact.invoice_id, 'paid'],
 * })
 *
 * this.publisher.publish(InvoicePaid, invoice)
 * ```
 */
export function defineEvent<const N extends string, S extends z.ZodType>(
	name: N,
	schema: S,
): EventContract<N, S>
export function defineEvent<const N extends string, S extends z.ZodType>(
	name: N,
	schema: S,
	options: EventOptions<S>,
): IdentifiedEventContract<N, S>
export function defineEvent<const N extends string, S extends z.ZodType>(
	name: N,
	schema: S,
	options?: EventOptions<S>,
): EventContract<N, S> {
	// EventBridge rejects an empty DetailType, and only at send time — by then
	// the publish is fire-and-forget and the failure is a log line nobody reads.
	if (name.length === 0) {
		throw new Error('[defineEvent] an event needs a non-empty name')
	}

	// The architecture document's `events` section: the name, nothing else.
	recordEventArchitecture(name)

	return Object.freeze({
		name,
		schema,
		...(options && {
			identifier: options.identifier,
		}),
	})
}
