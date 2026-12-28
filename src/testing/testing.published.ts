import type { EventContract, EventPayload } from '@/contract/event.js'
import {
	MemoryPublisherAdapter,
	type RecordedPublication,
} from '@/publisher/memory/memory.adapter.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'

/** What resolves a provider: a Nest app, a `TestingModule`, a `ModuleRef`. */
export type ProviderResolver = {
	get(
		token: symbol,
		options?: {
			strict?: boolean
		},
	): unknown
}

/** The publications of one app, read off its memory adapter. */
export type PublishedEvents = {
	/** Every publication, in publish order: `{ name, data, correlationId? }`. */
	all(): readonly RecordedPublication[]
	/** The event names, in publish order — what a test of the order compares. */
	names(): string[]
	/** The payloads published as `event`, in order, typed by its schema. */
	of<E extends EventContract>(event: E): EventPayload<E>[]
	/** How many times `event` was published (`0` when never). */
	count(event: EventContract): number
	/** Forgets every publication: call it in `beforeEach` / `afterEach`. */
	clear(): void
}

/**
 * The reading side of `PublisherTestingModule`: what the test's app
 * published, in order.
 *
 * @example
 * ```ts
 * const published = publishedEvents(app)
 * beforeEach(() => published.clear())
 *
 * await signUp.execute(input)
 * expect(published.names()).toEqual(['iam.user_signed_up'])
 * expect(published.of(UserSignedUp)).toEqual([
 *   expect.objectContaining({ identifier: user.user_id }),
 * ])
 * ```
 *
 * @throws {Error} when the app's publisher is not `PublisherTestingModule`'s —
 * a test against the bus would be reading nothing.
 */
export function publishedEvents(app: ProviderResolver): PublishedEvents {
	const adapter = app.get(PUBLISHER_ADAPTER, {
		strict: false,
	})
	if (!(adapter instanceof MemoryPublisherAdapter)) {
		throw new Error(
			'publishedEvents needs PublisherTestingModule.register({ project }) from @turystack/nestjs-events/testing — this app publishes to a bus',
		)
	}
	return {
		all: () => adapter.records,
		clear: () => adapter.clear(),
		count: (event) =>
			adapter.records.filter((record) => record.name === event.name).length,
		names: () => adapter.records.map((record) => record.name),
		of: <E extends EventContract>(event: E) =>
			adapter.records
				.filter((record) => record.name === event.name)
				.map((record) => record.data as EventPayload<E>),
	}
}
