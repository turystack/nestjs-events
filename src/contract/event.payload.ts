import type { z } from 'zod'

import { type ActorContext, actorOfContext } from '@/contract/actor.js'
import type { EventContract, EventIdentifierParts } from '@/contract/event.js'
import { eventIdentifier } from '@/contract/event-identifier.js'

/** What this module reads of a zod schema (`_zod.def`), structurally. */
type SchemaDefinition = {
	type?: string
	catchall?: unknown
	coerce?: boolean
	element?: unknown
	getter?: () => unknown
	in?: unknown
	innerType?: unknown
	items?: readonly unknown[]
	left?: unknown
	options?: readonly unknown[]
	rest?: unknown
	right?: unknown
	shape?: Record<string, unknown>
	valueType?: unknown
}

type Fields = Record<string, unknown>

function definitionOf(schema: unknown): SchemaDefinition | undefined {
	return (
		schema as
			| {
					_zod?: {
						def?: SchemaDefinition
					}
			  }
			| null
			| undefined
	)?._zod?.def
}

/** What a wrapper (optional, nullable, default, lazy, pipe…) wraps. */
function innerOf(definition: SchemaDefinition): unknown {
	return definition.innerType ?? definition.in ?? definition.getter?.()
}

type Shape = Record<string, unknown>

/**
 * The fields a schema declares, through its wrappers: one shape, or one per
 * option of a union. Both sides of an intersection count together.
 */
function shapesOf(schema: unknown): Shape[] {
	const definition = definitionOf(schema)

	if (!definition) {
		return []
	}

	if (definition.type === 'object') {
		return [
			definition.shape ?? {},
		]
	}

	if (definition.type === 'intersection') {
		const right = shapesOf(definition.right)

		return shapesOf(definition.left).flatMap((left) =>
			right.map((shape) => ({
				...left,
				...shape,
			})),
		)
	}

	return definition.options
		? definition.options.flatMap(shapesOf)
		: shapesOf(innerOf(definition))
}

/** The shapes the given values can still be: which option holds decides what is missing. */
function possibleShapes(shapes: Shape[], given: Fields): Shape[] {
	if (shapes.length < 2) {
		return shapes
	}

	const possible = shapes.filter((shape) =>
		Object.entries(shape).every(
			([key, field]) =>
				given[key] === undefined ||
				accepts(field, declaredFields(field, given[key])),
		),
	)

	return possible.length > 0 ? possible : shapes
}

function accepts(schema: unknown, value: unknown): boolean {
	return (schema as z.ZodType).safeParse(value).success
}

/** The value as a coerced field (`z.coerce.date()`) reads it; any other, as given. */
function coerced(schema: unknown, value: unknown): unknown {
	const definition = definitionOf(schema)

	if (!definition) {
		return value
	}

	if (!definition.coerce) {
		return coerced(innerOf(definition), value)
	}

	const result = (schema as z.ZodType).safeParse(value)

	return result.success ? result.data : value
}

/** How many fields a value holds, at any depth. */
function fieldCount(value: unknown): number {
	if (typeof value !== 'object' || value === null || value instanceof Date) {
		return 0
	}

	return Object.values(value).reduce<number>(
		(total, item) => total + 1 + fieldCount(item),
		0,
	)
}

/** Of the options that accept their own copy, the one that keeps the most. */
function declaredByUnion(options: readonly unknown[], value: unknown): unknown {
	const copies = options
		.map((option) => ({
			copy: declaredFields(option, value),
			option,
		}))
		.filter(({ copy, option }) => accepts(option, copy))
		.map(({ copy }) => copy)

	return copies.reduce(
		(best, copy) => (fieldCount(copy) > fieldCount(best) ? copy : best),
		copies.length > 0 ? copies[0] : value,
	)
}

/**
 * A copy of `value` with only the fields the schema declares, at any depth.
 * The values are the caller's own, never the schema's output: a transform
 * runs once, on the consumer. What the schema does not describe — a loose
 * object, the input of a `z.preprocess`, a scalar, a value of the wrong type —
 * is kept for the validation that follows to judge.
 */
export function declaredFields(schema: unknown, value: unknown): unknown {
	const definition = definitionOf(schema)

	if (
		!definition ||
		typeof value !== 'object' ||
		value === null ||
		value instanceof Date
	) {
		return value
	}

	switch (definition.type) {
		case 'object': {
			const catchall = definitionOf(definition.catchall)

			if (Array.isArray(value) || (catchall && catchall.type !== 'never')) {
				return value
			}

			const source = value as Fields

			// Read by key, not spread: an entity's getters live on its prototype.
			return Object.fromEntries(
				Object.entries(definition.shape ?? {})
					.filter(([key]) => source[key] !== undefined)
					.map(([key, field]) => [
						key,
						declaredFields(field, source[key]),
					]),
			)
		}
		case 'array':
		case 'tuple':
			return Array.isArray(value)
				? value.map((item, index) =>
						declaredFields(
							definition.element ??
								definition.items?.[index] ??
								definition.rest,
							item,
						),
					)
				: value
		case 'record':
			return Object.fromEntries(
				Object.entries(value).map(([key, item]) => [
					key,
					declaredFields(definition.valueType, item),
				]),
			)
		case 'union':
			return declaredByUnion(definition.options ?? [], value)
		case 'intersection':
			return {
				...(declaredFields(definition.left, value) as Fields),
				...(declaredFields(definition.right, value) as Fields),
			}
		default:
			return declaredFields(innerOf(definition), value)
	}
}

/**
 * Who acted, as a payload states it: its `actor` field. Six fields, always
 * present, `null` when they do not apply.
 *
 * Not the envelope's block ({@link ActorContext} read by `actorOfContext`):
 * a payload is a contract with whoever reads the event, so it says what it has
 * always said. `user_agent` is `null` and an outside provider is `system`
 * here; the envelope beside it carries both.
 */
function payloadActorOf(
	context: ActorContext | undefined,
	shape: Record<string, unknown>,
): Fields {
	// The envelope's rule: a provider is no person, whoever the context names.
	const { actor_user_id: actorUserId } = actorOfContext(context)
	const actor = actorUserId === null ? undefined : context?.actor
	const fields: Fields = {
		client: actor?.client ?? null,
		ip_address: context?.ipAddress ?? null,
		kind: actor ? (actor.kind ?? 'user') : 'system',
		session_id: actor?.sessionId ?? null,
		user_agent: null,
		user_id: actor?.id ?? null,
	}

	return Object.fromEntries(
		Object.keys(shape)
			.filter((key) => key in fields)
			.map((key) => {
				// A client the contract does not know is no client: the event of a
				// write that already happened is not refused for it.
				const isKept = key === 'kind' || accepts(shape[key], fields[key])

				return [
					key,
					isKept ? fields[key] : null,
				]
			}),
	)
}

/** What the publisher knows and the caller does not have to say. */
export type PublishOrigin = {
	context: ActorContext | undefined
	now: Date
}

/**
 * The identifier an event derives from its fact. A coerced field reaches the
 * event's function as its type says, never as the text it was given in. Over
 * values the schema refuses, a failure of that function is left for the
 * validation to tell: it names the field.
 */
function identifierOf(
	event: EventContract,
	fact: Fields,
	shapes: Shape[],
): string | undefined {
	const partsOf = event.identifier as (fact: Fields) => EventIdentifierParts
	const declared: Shape = Object.assign({}, ...shapes)
	const known = Object.fromEntries(
		Object.entries(fact).map(([key, value]) => [
			key,
			coerced(declared[key], value),
		]),
	)

	try {
		return eventIdentifier(...partsOf(known))
	} catch (error) {
		const isRefused = Object.entries(fact).some(
			([key, value]) =>
				declared[key] !== undefined &&
				!accepts(declared[key], declaredFields(declared[key], value)),
		)

		if (isRefused) {
			return undefined
		}

		throw error
	}
}

/**
 * The payload an event goes out with: the fields its schema declares of what
 * the caller passed, plus what the caller left out and the publisher knows —
 * `actor`, `occurred_at` and, when the event declares how, `identifier`. A
 * field the caller passes is never replaced. In a union, the options the given
 * values rule out say nothing about what is missing.
 */
export function eventPayloadOf(
	event: EventContract,
	data: unknown,
	origin: PublishOrigin,
): unknown {
	const shapes = shapesOf(event.schema)

	if (shapes.length === 0 || typeof data !== 'object' || data === null) {
		return declaredFields(event.schema, data)
	}

	const given = data as Fields
	const fact: Fields = {
		...given,
	}

	// Read by key as well: an entity's getters live on its prototype.
	for (const key of new Set(shapes.flatMap((shape) => Object.keys(shape)))) {
		if (given[key] !== undefined) {
			fact[key] = given[key]
		}
	}

	const possible = possibleShapes(shapes, fact)
	// A field the contract makes optional is the caller's to say: filling it
	// would change what the event has always carried.
	const missingField = (key: string) =>
		fact[key] === undefined
			? possible
					.map((shape) => shape[key])
					.find((field) => field !== undefined && !accepts(field, undefined))
			: undefined
	const [actorShape] = shapesOf(missingField('actor'))

	if (actorShape?.kind) {
		fact.actor = payloadActorOf(origin.context, actorShape)
	}

	// Filled even where the schema makes it optional: an event that says how its
	// identifier is built never goes out without one.
	const holdsIdentifier = possible.some((shape) => shape.identifier)

	if (event.identifier && holdsIdentifier && fact.identifier === undefined) {
		// Built before `occurred_at` is filled: the publisher's clock is not the
		// fact's, and an identifier made of it would change on a retry.
		fact.identifier = identifierOf(event, fact, possible)
	}

	const occurredAt = missingField('occurred_at')

	if (occurredAt) {
		const isDate = accepts(occurredAt, origin.now)

		fact.occurred_at = isDate ? origin.now : origin.now.toISOString()
	}

	return declaredFields(event.schema, fact)
}

/**
 * The largest event the bus takes: EventBridge refuses an entry of 1 MiB, and
 * SQS a message of the same size with the bus's own fields around it. What is
 * left is their room.
 */
export const EVENT_MAX_BYTES = 1_000_000

/** Thrown by `publish`, before the commit, for an event the bus would refuse. */
export class EventTooLargeError extends Error {
	override readonly name = 'EventTooLargeError'

	constructor(
		readonly event: string,
		readonly bytes: number,
	) {
		super(
			`[events] '${event}' has ${bytes} bytes, above the ${EVENT_MAX_BYTES} the bus takes — publish the ids or a reference, or split the fact into several events`,
		)
	}
}

export function assertEventFits(event: string, detail: string): void {
	const bytes = Buffer.byteLength(detail, 'utf8')

	if (bytes > EVENT_MAX_BYTES) {
		throw new EventTooLargeError(event, bytes)
	}
}
