/**
 * Every event `defineEvent` declared in this process, as plain data — what
 * the architecture document lists in its `events` section. On `globalThis`
 * under a `Symbol.for` key, so a second copy of this package records into
 * the same registry. Holds the name only: never the schema, never a value.
 */

export type EventArchitectureRecord = {
	/** The EventBridge `DetailType`. */
	name: string
}

type EventArchitectureRegistry = {
	events: Map<string, EventArchitectureRecord>
}

const REGISTRY = Symbol.for('@turystack/nestjs-events:architecture')

function registry(): EventArchitectureRegistry {
	const scope = globalThis as Record<
		symbol,
		EventArchitectureRegistry | undefined
	>
	scope[REGISTRY] ??= {
		events: new Map(),
	}
	return scope[REGISTRY]
}

/** Records an event; the same name again overwrites. Never throws. */
export function recordEventArchitecture(name: string): void {
	try {
		registry().events.set(name, {
			name,
		})
	} catch {
		// Recording is a description, never a reason for defineEvent to fail.
	}
}

/** The recorded events, sorted by name. */
export function recordedEvents(): EventArchitectureRecord[] {
	return [
		...registry().events.values(),
	]
		.map((record) => ({
			...record,
		}))
		.sort((a, b) => a.name.localeCompare(b.name))
}

/** Empties the registry — for tests. */
export function clearEventArchitecture(): void {
	registry().events.clear()
}
