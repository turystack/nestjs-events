import {
	type EventBridgeClient,
	PutEventsCommand,
	type PutEventsCommandOutput,
} from '@aws-sdk/client-eventbridge'

import { encodePayload } from '@/contract/envelope.js'
import type {
	OutgoingPublish,
	PublisherAdapter,
} from '@/publisher/publisher.adapter.interface.js'

/**
 * Why EventBridge refused the entry, when it did.
 *
 * `PutEvents` answers 200 even when the entry failed — the failure lives in
 * `FailedEntryCount` and in the entry's `ErrorCode`. A count without a named
 * entry is still a failure: claiming delivery would be a guess.
 */
function refusal(
	response: Pick<PutEventsCommandOutput, 'Entries' | 'FailedEntryCount'>,
): string | undefined {
	const [entry] = response.Entries ?? []

	if (entry?.ErrorCode) {
		return entry.ErrorMessage ?? entry.ErrorCode
	}

	if ((response.FailedEntryCount ?? 0) > 0) {
		return `PutEvents reported ${response.FailedEntryCount} failed entries without naming them`
	}

	return undefined
}

export interface AwsPublisherClients {
	eventBridge: {
		busName: string
		client: EventBridgeClient
		source: string
	}
}

/**
 * AWS transport: every publish is an event on one EventBridge bus, and the
 * input `name` becomes the event's `DetailType`.
 *
 * Every consumer is an EventBridge rule (straight to a lambda, or through the
 * handler's queue), so the bus is the only destination there is.
 */
export class AwsAdapter implements PublisherAdapter {
	private readonly _eventBridge: AwsPublisherClients['eventBridge']

	constructor(clients: AwsPublisherClients) {
		this._eventBridge = clients.eventBridge
	}

	get source(): string {
		return this._eventBridge.source
	}

	/**
	 * @throws when the call fails **or** when EventBridge refused the entry —
	 * a 200 with a failed entry is still an event nobody received.
	 */
	async publish(input: OutgoingPublish) {
		const response = await this._eventBridge.client.send(
			new PutEventsCommand({
				Entries: [
					{
						Detail:
							input.detail ??
							encodePayload(input.data, {
								actor: input.actor,
								correlationId: input.correlationId,
								publishedAt: input.publishedAt,
								test: input.test,
							}),
						DetailType: input.name,
						EventBusName: this._eventBridge.busName,
						Source: input.source ?? this._eventBridge.source,
					},
				],
			}),
		)

		const reason = refusal(response ?? {})

		if (reason) {
			throw new Error(`EventBridge refused \`${input.name}\`: ${reason}`)
		}
	}
}
