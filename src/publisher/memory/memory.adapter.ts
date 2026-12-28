import superjson from 'superjson'

import type { EnvelopeActor } from '@/contract/actor.js'
import type {
	LocalReceiver,
	OutgoingPublish,
	PublisherAdapter,
} from '@/publisher/publisher.adapter.interface.js'

/** One publication the memory adapter recorded, in publish order. */
export type RecordedPublication = {
	/** Correlation id of the operation that published, when there was one. */
	correlationId?: string
	/**
	 * Who acted, as the envelope carries it — present when the app has
	 * `@turystack/nestjs-context`.
	 */
	actor?: EnvelopeActor
	/**
	 * The payload as the bus would carry it: a superjson round trip taken at
	 * publish time, so a `Date` stays a `Date` and a later change to the
	 * caller's object does not rewrite the record.
	 */
	data: unknown
	/** The event's name, the EventBridge `DetailType`. */
	name: string
}

/**
 * The transport of `PublisherTestingModule` (`@turystack/nestjs-events/testing`)
 * — unit and integration tests only; a running app always publishes to a
 * bus, the emulator's locally. It records each publication, in order, and
 * hands it to the in-process receivers registered for its name
 * (`receiveLocally` — the notification worker of
 * `@turystack/nestjs-notifications` is one), so a test runs the flow without a bus; with none registered it only
 * records. A test proves the call: the right event, with the right payload,
 * in the right order. The async path (bus → rule → queue → handler) is
 * proven on the emulator (`pnpm infra:local`, the local E2E target) and on
 * a deployed stage, by E2E Smoke after each deploy and E2E Full in the
 * Nightly.
 */
export class MemoryPublisherAdapter implements PublisherAdapter {
	private readonly _records: RecordedPublication[] = []
	private readonly _receivers: {
		names: ReadonlySet<string>
		receiver: LocalReceiver
	}[] = []

	get records(): readonly RecordedPublication[] {
		return [
			...this._records,
		]
	}

	async publish(input: OutgoingPublish): Promise<void> {
		// The wire's round trip: a receiver reads what a worker would read.
		const data = superjson.parse(superjson.stringify(input.data))

		this._records.push({
			...(input.correlationId !== undefined && {
				correlationId: input.correlationId,
			}),
			...(input.actor !== undefined && {
				actor: input.actor,
			}),
			data,
			name: input.name,
		})

		for (const { names, receiver } of this._receivers) {
			if (names.has(input.name)) {
				await receiver({
					data,
					name: input.name,
				})
			}
		}
	}

	receiveLocally(names: readonly string[], receiver: LocalReceiver): void {
		this._receivers.push({
			names: new Set(names),
			receiver,
		})
	}

	clear(): void {
		this._records.length = 0
	}
}
