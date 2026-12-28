import { describe, expect, it } from 'vitest'

import {
	ACTOR_FIELD_MAX_LENGTH,
	actorOfContext,
	readEnvelopeActor,
	SYSTEM_ACTOR,
} from '@/contract/actor.js'
import {
	decodePayload,
	encodePayload,
	wrapEnvelope,
} from '@/contract/envelope.js'

const USER = {
	actor_kind: 'user',
	actor_user_id: 'usr_1',
	client: 'console',
	ip_address: '189.40.12.80',
	session_id: 'ses_1',
	user_agent: 'Mozilla/5.0',
} as const

describe('actorOfContext', () => {
	it('maps the signed-in person, with session, client, address and agent', () => {
		expect(
			actorOfContext({
				actor: {
					client: 'console',
					id: 'usr_1',
					sessionId: 'ses_1',
				},
				ipAddress: '189.40.12.80',
				userAgent: 'Mozilla/5.0',
			}),
		).toEqual(USER)
	})

	it('is the operator only when the actor says so', () => {
		expect(
			actorOfContext({
				actor: {
					id: 'usr_1',
					kind: 'operator',
				},
			}).actor_kind,
		).toBe('operator')
		expect(
			actorOfContext({
				actor: {
					id: 'usr_1',
					kind: 'anything',
				},
			}).actor_kind,
		).toBe('user')
	})

	it.each([
		[
			'no context',
			undefined,
		],
		[
			'no actor',
			{
				ipAddress: '1.1.1.1',
			},
		],
		[
			'a blank actor id',
			{
				actor: {
					id: '  ',
				},
			},
		],
	])(
		'is the system with %s — never an address without a person',
		(_label, context) => {
			expect(actorOfContext(context)).toEqual(SYSTEM_ACTOR)
		},
	)

	it('is the provider when a webhook declared one', () => {
		expect(
			actorOfContext({
				actor: {
					id: 'usr_1',
				},
				provider: 'stripe',
			}),
		).toEqual({
			...SYSTEM_ACTOR,
			actor_kind: 'provider',
		})
	})

	it('cuts an overlong field and turns a blank one into null', () => {
		const block = actorOfContext({
			actor: {
				client: ' ',
				id: 'usr_1',
			},
			userAgent: 'a'.repeat(ACTOR_FIELD_MAX_LENGTH + 10),
		})

		expect(block.client).toBeNull()
		expect(block.user_agent).toHaveLength(ACTOR_FIELD_MAX_LENGTH)
	})

	it('hands out a fresh system block, so nobody mutates the shared one', () => {
		const block = actorOfContext(undefined)

		expect(block).not.toBe(SYSTEM_ACTOR)
		expect(Object.isFrozen(SYSTEM_ACTOR)).toBe(true)
	})
})

describe('readEnvelopeActor', () => {
	it('reads a consistent block', () => {
		expect(readEnvelopeActor(USER)).toEqual(USER)
		expect(readEnvelopeActor(SYSTEM_ACTOR)).toEqual(SYSTEM_ACTOR)
	})

	it('keeps the six fields and nothing else', () => {
		expect(
			readEnvelopeActor({
				...USER,
				extra: 'x',
			}),
		).toEqual(USER)
	})

	it.each([
		[
			'not an object',
			'user',
		],
		[
			'an array',
			[],
		],
		[
			'an unknown kind',
			{
				...USER,
				actor_kind: 'robot',
			},
		],
		[
			'a non-string field',
			{
				...USER,
				session_id: 1,
			},
		],
		[
			'a missing field',
			{
				actor_kind: 'system',
			},
		],
		[
			'a person with no id',
			{
				...USER,
				actor_user_id: null,
			},
		],
		[
			'a system with a person',
			{
				...USER,
				actor_kind: 'system',
			},
		],
		[
			'a blank person',
			{
				...USER,
				actor_user_id: '  ',
			},
		],
		[
			'an overlong field',
			{
				...USER,
				user_agent: 'a'.repeat(513),
			},
		],
		[
			'a provider with an address',
			{
				...SYSTEM_ACTOR,
				actor_kind: 'provider',
				ip_address: '1.1.1.1',
			},
		],
	])('drops %s', (_label, value) => {
		expect(readEnvelopeActor(value)).toBeUndefined()
	})
})

describe('the envelope carries the block and the instant', () => {
	it('round-trips actor, correlation id and published_at', () => {
		const decoded = decodePayload(
			JSON.parse(
				encodePayload(
					{
						identifier: 'a',
					},
					{
						actor: USER,
						correlationId: 'req-1',
						publishedAt: '2026-09-24T16:02:08.000Z',
					},
				),
			),
		)

		expect(decoded).toEqual({
			actor: USER,
			body: {
				identifier: 'a',
			},
			correlationId: 'req-1',
			publishedAt: '2026-09-24T16:02:08.000Z',
		})
	})

	it('still takes the correlation id alone, as before', () => {
		expect(wrapEnvelope('x', 'req-2')).toEqual({
			data: 'x',
			turystack: {
				correlation_id: 'req-2',
				version: 2,
			},
		})
	})

	it('reads an envelope of an older publisher, with no block, as version 2 without an actor', () => {
		const decoded = decodePayload({
			json: {
				data: {
					identifier: 'a',
				},
				turystack: {
					correlation_id: 'req-3',
					version: 2,
				},
			},
		})

		expect(decoded).toEqual({
			body: {
				identifier: 'a',
			},
			correlationId: 'req-3',
		})
	})

	it('says when it refused a block, and only then', () => {
		const refused = decodePayload({
			json: {
				data: 1,
				turystack: {
					actor: {
						...USER,
						actor_kind: 'system',
					},
					version: 2,
				},
			},
		})
		const none = decodePayload({
			json: {
				data: 1,
				turystack: {
					version: 2,
				},
			},
		})

		expect(refused.actorRejected).toBe(true)
		expect(refused.actor).toBeUndefined()
		expect(none).not.toHaveProperty('actorRejected')
	})

	it('ignores a malformed block and an empty instant', () => {
		const decoded = decodePayload({
			json: {
				data: 1,
				turystack: {
					actor: {
						actor_kind: 'robot',
					},
					published_at: '',
					version: 2,
				},
			},
		})

		expect(decoded).toEqual({
			actorRejected: true,
			body: 1,
		})
	})
})
