import { z } from 'zod'

/**
 * One piece of the fact an event announces: an id, a transition, a persisted
 * instant, a counter.
 */
export type EventIdentifierPart = bigint | Date | number | string

/** What joins the parts. Never appears unescaped inside a part. */
export const EVENT_IDENTIFIER_SEPARATOR = '#'

/**
 * Longest identifier accepted. The consumer keys its deduplication record on
 * the identifier plus the event name, and a store key has a ceiling (2048
 * bytes on DynamoDB); an id, a transition and an instant fit in a tenth of it.
 */
export const EVENT_IDENTIFIER_MAX_LENGTH = 512

/**
 * The `identifier` of an event payload: the string {@link eventIdentifier}
 * builds. A consumer only reads it as the deduplication key, so the contract
 * holds its bounds, not a shape.
 */
export const eventIdentifierSchema = z
	.string()
	.min(1)
	.max(EVENT_IDENTIFIER_MAX_LENGTH)
	.meta({
		description:
			'Deduplication key, derived from the fact the event announces (eventIdentifier).',
		example: '0193b2c0-4a1c-7d10-9e21-5b6c7d8e9f02#2026-12-06T12:00:00.123Z',
	})

/** `%` first, so the escape of `#` is never escaped again. */
function escapePart(text: string): string {
	return text
		.replaceAll('%', '%25')
		.replaceAll(EVENT_IDENTIFIER_SEPARATOR, '%23')
}

function textOf(part: EventIdentifierPart, position: number): string {
	if (part instanceof Date) {
		const time = part.getTime()

		if (Number.isNaN(time)) {
			throw new Error(
				`[eventIdentifier] part ${position} is an invalid Date — an identifier is built from persisted data, and an invalid Date was never persisted`,
			)
		}

		return part.toISOString()
	}

	if (typeof part === 'number') {
		if (!Number.isFinite(part)) {
			throw new Error(
				`[eventIdentifier] part ${position} is ${part} — a counter or a version is a finite number`,
			)
		}

		return String(part)
	}

	if (typeof part === 'bigint') {
		return part.toString()
	}

	if (typeof part !== 'string') {
		throw new Error(
			`[eventIdentifier] part ${position} is ${part === null ? 'null' : typeof part} — every part is a value the fact holds; a missing one would collapse two facts into one key`,
		)
	}

	if (part.trim().length === 0) {
		throw new Error(
			`[eventIdentifier] part ${position} is empty — every part is a value the fact holds; an empty one would collapse two facts into one key`,
		)
	}

	return escapePart(part)
}

/**
 * The `identifier` of an event, derived from the fact it announces — never
 * generated at publish time.
 *
 * The consumer deduplicates on `identifier` + the event name. So the same
 * fact must always give the same identifier (a retried use-case, a replayed
 * request, a scheduler that runs twice over the same row), and two different
 * facts must never give the same one. A random id gives neither: a retry is a
 * second fact. A clock read at publish time gives neither: it is not the
 * fact's.
 *
 * Pick the parts by what makes the fact unique in its context:
 *
 * | Action | Parts |
 * |---|---|
 * | create | the id of the row the action created |
 * | update (repeatable) | the row id + the persisted per-row version (`version`, or `updated_at` when the row keeps it strictly increasing) |
 * | delete / archive | the row id + the persisted `deleted_at` (or the transition, when it can happen once) |
 * | one-time transition | the row id + the transition (`paid`, `expired`) |
 * | repeatable request (an OTP sent) | the id of the row the request created |
 * | scheduler work | the row id + the period or window the run covers (`2026-12-06`) |
 * | external webhook | the provider's event id |
 *
 * Rules:
 *
 * - **Joined, escaped, injective.** Parts are joined by `#`; a `%` or `#`
 *   inside a string part is percent-escaped first, so `('a#b', 'c')` and
 *   `('a', 'b#c')` never meet. The order of the parts is part of the key.
 * - **Nothing missing.** An empty or blank string, `null`, `undefined`, `NaN`,
 *   an infinite number or an invalid `Date` throws: a missing piece would
 *   collapse two facts into one key, and the second would be dropped as a
 *   duplicate.
 * - **A `Date` is its full ISO form** (`toISOString()`, UTC). That is every
 *   digit a JavaScript `Date` holds — milliseconds. A `timestamptz` holds
 *   microseconds and Drizzle's `date` mode truncates them, so a `Date` read
 *   back from a column is a faithful part only when the column is written at
 *   millisecond precision and strictly increasing per row. Otherwise pass a
 *   `version` counter, or the column read as text with its microseconds.
 * - **No clock, no randomness.** `new Date()`, `Date.now()`, `generateId()`,
 *   `uuidv7()`, `randomUUID()` are not parts: they change on a retry. `gate:event-identifier-from-fact`
 *   refuses them in a use-case's or an orchestrator's publish.
 *
 * @example
 * ```ts
 * eventIdentifier(role.role_id)                         // RoleCreated
 * eventIdentifier(role.role_id, updated.updated_at)     // RoleUpdated
 * eventIdentifier(invoice.invoice_id, 'paid')           // InvoicePaid
 * eventIdentifier(stripeEvent.id)                       // a webhook
 * ```
 */
export function eventIdentifier(
	...parts: [
		EventIdentifierPart,
		...EventIdentifierPart[],
	]
): string {
	if (parts.length === 0) {
		throw new Error(
			'[eventIdentifier] needs at least one part — the identifier is derived from the fact, and a fact has at least an id',
		)
	}

	const identifier = parts
		.map((part, index) => textOf(part, index))
		.join(EVENT_IDENTIFIER_SEPARATOR)

	if (identifier.length > EVENT_IDENTIFIER_MAX_LENGTH) {
		throw new Error(
			`[eventIdentifier] ${identifier.length} characters, above ${EVENT_IDENTIFIER_MAX_LENGTH} — the parts are ids, transitions and instants, not content`,
		)
	}

	return identifier
}
