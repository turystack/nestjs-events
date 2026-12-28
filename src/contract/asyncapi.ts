import { z } from 'zod'

import { ENVELOPE_VERSION } from '@/contract/envelope.js'
import type { EventContract } from '@/contract/event.js'

/** One event of the document: the contract, and who publishes it. */
export type AsyncApiEvent = {
	event: EventContract
	/** What happened, one sentence: the channel's description. */
	description: string
	/** The use-case or orchestrator that publishes it, after its commit. */
	publishedBy: string
	/** The handlers that react to it, by class name. */
	consumedBy?: readonly string[]
}

export type AsyncApiOptions = {
	title: string
	version: string
	events: readonly AsyncApiEvent[]
}

type JsonObject = Record<string, unknown>

/**
 * `iam.role_created` → `role_created`: the channel, under its domain's tag. Two
 * domains with an event of the same name keep the whole name in both.
 */
function channelOf(
	name: string,
	names: readonly string[],
): {
	channel: string
	domain: string
} {
	const [domain, ...rest] = name.split('.')

	const channel = rest.join('.') || name
	const isShared = names.some(
		(other) =>
			other !== name && (other === channel || other.endsWith(`.${channel}`)),
	)

	return {
		channel: isShared ? name : channel,
		domain: domain ?? name,
	}
}

/**
 * The AsyncAPI 3 document of a project's events, from the same `defineEvent`
 * contracts the publisher and the workers import: one channel per event,
 * tagged with its domain, its message the envelope the bus carries
 * (`turystack.version`, the correlation id, and the payload's JSON Schema
 * under `data`), and the `send` operation of whoever publishes it. What the
 * blueprint's Events tab renders; written by the project's events package,
 * never by hand.
 *
 * @example
 * ```ts
 * asyncApiDocument({
 *   events: [{ description: 'A role was created.', event: RoleCreated, publishedBy: 'CreateRoleUseCase' }],
 *   title: 'Acme events',
 *   version: '1.0.0',
 * })
 * ```
 */
export function asyncApiDocument(options: AsyncApiOptions): JsonObject {
	const channels: JsonObject = {}
	const operations: JsonObject = {}
	const messages: JsonObject = {}
	const seen = new Set<string>()

	const names = options.events.map(({ event }) => event.name)

	for (const {
		consumedBy,
		description,
		event,
		publishedBy,
	} of options.events) {
		if (seen.has(event.name)) {
			throw new Error(
				`[asyncApiDocument] '${event.name}' is listed twice — one channel per event`,
			)
		}

		seen.add(event.name)

		const { channel, domain } = channelOf(event.name, names)

		channels[channel] = {
			address: event.name,
			description,
			messages: {
				[channel]: {
					$ref: `#/components/messages/${channel}`,
				},
			},
			tags: [
				{
					name: domain,
				},
			],
			title: event.name,
		}
		operations[`${domain}_publishes_${channel}`] = {
			action: 'send',
			channel: {
				$ref: `#/channels/${channel}`,
			},
			description: `${publishedBy} publishes it after its transaction commits.`,
			messages: [
				{
					$ref: `#/channels/${channel}/messages/${channel}`,
				},
			],
			title: `${publishedBy} publishes ${event.name}`,
		}
		for (const consumer of consumedBy ?? []) {
			operations[`${consumer}_receives_${channel}`] = {
				action: 'receive',
				channel: {
					$ref: `#/channels/${channel}`,
				},
				messages: [
					{
						$ref: `#/channels/${channel}/messages/${channel}`,
					},
				],
				title: `${consumer} receives ${event.name}`,
			}
		}

		messages[channel] = {
			name: event.name,
			payload: {
				properties: {
					data: z.toJSONSchema(event.schema, {
						io: 'input',
						// A Date crosses the bus as its ISO string; without this it leaves the contract untyped.
						override: (ctx) => {
							if (ctx.zodSchema._zod.def.type === 'date') {
								ctx.jsonSchema.type = 'string'
								ctx.jsonSchema.format = 'date-time'
							}
						},
						unrepresentable: 'any',
					}),
					turystack: {
						properties: {
							correlation_id: {
								type: 'string',
							},
							version: {
								const: ENVELOPE_VERSION,
							},
						},
						required: [
							'version',
						],
						type: 'object',
					},
				},
				required: [
					'turystack',
					'data',
				],
				type: 'object',
			},
		}
	}

	return {
		asyncapi: '3.0.0',
		channels,
		components: {
			messages,
		},
		defaultContentType: 'application/json',
		info: {
			title: options.title,
			version: options.version,
		},
		operations,
	}
}
