/**
 * Who acted in the operation that published an event — the actor block the
 * envelope carries beside the correlation id.
 *
 * Read off the operation's context (`@turystack/nestjs-context`) by the
 * publisher, never passed by the caller: a domain that wrote the actor into
 * its payload by hand could write anyone. Snake case, like every key on the
 * wire. A consumer that keeps a trail (`@turystack/nestjs-audit`) writes it
 * as is.
 */

/** Who acted: a person, the platform's operator, a job, or an outside provider. */
export const ACTOR_KINDS = [
	'user',
	'operator',
	'system',
	'provider',
] as const

export type ActorKind = (typeof ACTOR_KINDS)[number]

/**
 * The actor block. Every field is present, `null` when it does not apply, so
 * a reader never tells "absent" from "empty":
 *
 * - `actor_kind` — `user` and `operator` are a signed-in person; `system` is
 *   no person (a job, a consumer, a scheduler — a write derived from another
 *   one has no actor of its own, and ties back to it by the correlation id);
 *   `provider` is an outside service calling in (a webhook).
 * - `actor_user_id`, `session_id`, `client`, `ip_address`, `user_agent` —
 *   set only for `user` and `operator`; `null` for `system` and `provider`.
 */
export type EnvelopeActor = {
	actor_kind: ActorKind
	actor_user_id: string | null
	session_id: string | null
	client: string | null
	ip_address: string | null
	user_agent: string | null
}

/**
 * What the publisher reads off the operation's context. Structural — the
 * shape `@turystack/nestjs-context`'s `RequestContext` has — so this package
 * builds against any version of it, and a field an older one lacks is simply
 * absent.
 */
export type ActorContext = {
	actor?: {
		/** Stable id of the authenticated person. */
		id: string
		/** `operator` when the session acts as the platform's operator; else a user. */
		kind?: string
		/** The sign-in the request rides on. */
		sessionId?: string
		/** The OAuth client that sign-in was made through. */
		client?: string
	}
	/** The request's origin address, when a person's request carries the operation. */
	ipAddress?: string
	/** The request's `user-agent`, when a person's request carries the operation. */
	userAgent?: string
	/**
	 * The outside provider whose call drives the operation (`stripe` on its
	 * webhook): the actor is `provider`, whoever else the context names.
	 */
	provider?: string
}

/** The block of no person: a job, a consumer, a scheduler. */
export const SYSTEM_ACTOR: Readonly<EnvelopeActor> = Object.freeze({
	actor_kind: 'system',
	actor_user_id: null,
	client: null,
	ip_address: null,
	session_id: null,
	user_agent: null,
})

/** The longest value a text field of the block keeps; the rest is cut. */
export const ACTOR_FIELD_MAX_LENGTH = 512

function text(value: unknown): string | null {
	if (typeof value !== 'string') {
		return null
	}

	const trimmed = value.trim()

	return trimmed === '' ? null : trimmed.slice(0, ACTOR_FIELD_MAX_LENGTH)
}

/**
 * The actor block of an operation, from its context — the one mapping, used
 * by the publisher for the envelope and by `@turystack/nestjs-audit`'s
 * `auditActor()`:
 *
 * - a `provider` in the context → `provider`, every other field `null`;
 * - an authenticated actor → `operator` when its `kind` says so, else
 *   `user`, with its session, client, and the request's address and agent;
 * - anything else — no actor, no context at all → `system`, all `null`.
 */
export function actorOfContext(
	context: ActorContext | undefined,
): EnvelopeActor {
	if (text(context?.provider)) {
		return {
			...SYSTEM_ACTOR,
			actor_kind: 'provider',
		}
	}

	const actor = context?.actor
	const actorUserId = text(actor?.id)

	if (!actor || !actorUserId) {
		return {
			...SYSTEM_ACTOR,
		}
	}

	return {
		actor_kind: actor.kind === 'operator' ? 'operator' : 'user',
		actor_user_id: actorUserId,
		client: text(actor.client),
		ip_address: text(context?.ipAddress),
		session_id: text(actor.sessionId),
		user_agent: text(context?.userAgent),
	}
}

const ACTOR_KEYS = [
	'actor_kind',
	'actor_user_id',
	'client',
	'ip_address',
	'session_id',
	'user_agent',
] as const

/**
 * The block as it arrived on the wire, when it is one; `undefined` when it
 * is not — a malformed block is dropped rather than half-trusted. Each field
 * is `null` or non-blank text of at most {@link ACTOR_FIELD_MAX_LENGTH}, as
 * {@link actorOfContext} writes it; and the block is consistent: a person's
 * fields only on `user` and `operator`, a person on those always.
 */
export function readEnvelopeActor(value: unknown): EnvelopeActor | undefined {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return undefined
	}

	const record = value as Record<string, unknown>
	const kind = record.actor_kind
	const isKind = ACTOR_KINDS.includes(kind as ActorKind)

	if (!isKind) {
		return undefined
	}

	for (const key of ACTOR_KEYS.slice(1)) {
		const field = record[key]
		// null, or text the publisher would have written: non-blank, cut
		const isField =
			field === null ||
			(typeof field === 'string' &&
				field.trim() !== '' &&
				field.length <= ACTOR_FIELD_MAX_LENGTH)

		if (!isField) {
			return undefined
		}
	}

	const block = Object.fromEntries(
		ACTOR_KEYS.map((key) => [
			key,
			record[key],
		]),
	) as EnvelopeActor
	const isPerson =
		block.actor_kind === 'user' || block.actor_kind === 'operator'

	if (isPerson !== (block.actor_user_id !== null)) {
		return undefined
	}

	if (!isPerson) {
		const carriesPersonFields =
			block.session_id !== null ||
			block.client !== null ||
			block.ip_address !== null ||
			block.user_agent !== null

		if (carriesPersonFields) {
			return undefined
		}
	}

	return block
}
