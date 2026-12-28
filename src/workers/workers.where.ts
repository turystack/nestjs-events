import type { z } from 'zod'

import type { EventContract } from '@/contract/event.js'

/**
 * Content filtering on a consumer's bus rule: the handler names the payload
 * fields it cares about, and EventBridge delivers only the events whose
 * payload matches — the rest never reach the queue, the function or the
 * bill. The handler states the filter once, typed against the event's
 * schema; the package writes it into every rule it generates (`deploy`,
 * `dev`, `local`) under the envelope's path, and checks it again when a
 * record arrives, so a record that reached the function some other way (a
 * redrive, an invocation by hand) is skipped instead of handled.
 *
 * Only the operators EventBridge supports on an event bus rule, and only
 * those whose meaning the runtime check reproduces exactly:
 * - a list of values — equality, the field is any of them;
 * - `{ 'anything-but': [...] }` — the field is present and none of them;
 * - `{ exists: boolean }` — the field is present (`null` counts) or absent.
 *
 * The rule sees the payload as published (`z.input`), the handler as parsed
 * (`z.output`); a filter is refused wherever the two can disagree — a field
 * with a default, `exists` or `null` on an optional field.
 *
 * https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern.html
 * https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern-operators.html
 */

/** A value an event pattern matches: JSON's strings, numbers, booleans and `null`. */
export type WhereScalar = string | number | boolean | null

/**
 * A non-empty list. EventBridge refuses an empty value list, and an empty
 * equality would match nothing — a consumer that never runs.
 */
type NonEmpty<T> = readonly [
	T,
	...T[],
]

/**
 * One field's condition, its values typed as the field.
 *
 * `anything-but` takes strings only or numbers only — EventBridge refuses a
 * list that mixes them, and a boolean or `null` in it.
 */
export type WhereCondition<V extends WhereScalar = WhereScalar> =
	| NonEmpty<V>
	| {
			readonly 'anything-but':
				| NonEmpty<Extract<V, string>>
				| NonEmpty<Extract<V, number>>
	  }
	| {
			readonly exists: boolean
	  }

/** A field's matchable value: an array field matches by its items. */
type LeafOf<T> = T extends readonly (infer I)[] ? I : T

/** The field's value with `undefined` (an optional field) set aside. */
type ValueOf<T> = Exclude<LeafOf<Exclude<T, undefined>>, undefined>

/**
 * A field with a default (`.default()`, `.prefault()`, `.catch()`): optional
 * in what is published (`I`), required in what the handler receives (`O`).
 * The publisher may omit it — the rule then sees nothing while the handler
 * would see the default — so no filter may name it.
 */
type IsDefaulted<I, O, K extends PropertyKey> = K extends keyof I
	? undefined extends I[K]
		? K extends keyof O
			? undefined extends O[K]
				? false
				: true
			: false
		: false
	: false

/**
 * The payload's fields a pattern can match: those whose value is a JSON
 * scalar (or a list of them), and that carry no default. An object, a
 * `Date`, a `bigint` is no leaf on the wire, so the type refuses it instead
 * of a filter that never matches.
 *
 * `keyof` of a union is the keys every member has, so on a multi-event
 * handler only a field of every event is offered.
 */
type WhereField<I, O> = {
	[K in keyof I & string]-?: [
		ValueOf<I[K]>,
	] extends [
		never,
	]
		? never
		: [
					ValueOf<I[K]>,
				] extends [
					WhereScalar,
				]
			? IsDefaulted<I, O, K> extends true
				? never
				: K
			: never
}[keyof I & string]

/**
 * The condition an optional field takes. Its publisher may set it to
 * `undefined` (superjson writes `null`, present to the rule) or leave it out
 * (absent), and the handler reads both as `undefined` — so `exists` and an
 * equality on `null` would tell apart two payloads the handler cannot. A
 * list of values and `anything-but` treat both alike: no match.
 */
type OptionalCondition<V extends WhereScalar> =
	| NonEmpty<Exclude<V, null>>
	| {
			readonly 'anything-but':
				| NonEmpty<Extract<V, string>>
				| NonEmpty<Extract<V, number>>
	  }

/**
 * The `where` of a handler whose events publish `I` and are received as
 * `O` (`z.input` and `z.output` of the schema): field → condition, every
 * field of the payload, every value of the field's type. Fields are ANDed —
 * the event matches when all of them do. A field with a default is not
 * offered; an optional field takes no `exists` and no `null`.
 *
 * @example
 * ```ts
 * // InvoicePaid: z.object({ intent: z.enum(['event_ticket', 'subscription']), … })
 * const where: EventWhere<z.input<typeof InvoicePaid.schema>> = {
 *   intent: ['event_ticket'],
 * }
 * ```
 */
export type EventWhere<I, O = I> = [
	I,
] extends [
	object,
]
	? {
			readonly [K in WhereField<I, O>]?: undefined extends I[K]
				? OptionalCondition<Extract<ValueOf<I[K]>, WhereScalar>>
				: WhereCondition<Extract<ValueOf<I[K]>, WhereScalar>>
		}
	: never

/**
 * The `where` of a handler of the events `E`: their published payloads
 * (`z.input` — what crosses the wire), and only the fields all of them have.
 */
export type WhereOf<E extends EventContract> = EventWhere<
	z.input<E['schema']>,
	z.output<E['schema']>
>

/** A handler's filter as its metadata keeps it: checked, field → condition. */
export type HandlerWhere = Readonly<Record<string, WhereCondition>>

/**
 * Where the payload sits in an event's `detail`: the publisher's
 * `encodePayload` writes superjson (`{ json, meta }`) around the turystack
 * envelope (`{ data, turystack }`), so a field of the payload is
 * `detail.json.data.<field>`. Nobody who declares a filter writes this path.
 */
export const WHERE_DETAIL_PATH = [
	'json',
	'data',
] as const

/**
 * The `metric` field of the log line a skipped record writes — fixed, so an
 * alarm finds it: a CloudWatch Logs metric filter
 * `{ $.metric = "nestjs_events.where_skipped" }` on the workers' log groups
 * counts the records the rule let through and the runtime refused. Any
 * count above zero means the bus and `matchesWhere` disagree (or a redrive
 * replayed foreign records): the rule should already have dropped them.
 */
export const WHERE_SKIPPED_METRIC = 'nestjs_events.where_skipped'

/** A field name EventBridge reads as a path (`.`) or an operator (`$or`). */
const RESERVED_FIELD = /[.]|^\$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object') {
		return false
	}
	const isArray = Array.isArray(value)
	return !isArray
}

function isScalar(value: unknown): value is WhereScalar {
	return (
		value === null ||
		typeof value === 'string' ||
		typeof value === 'boolean' ||
		(typeof value === 'number' && Number.isFinite(value))
	)
}

/** Why one condition is malformed, or `undefined` when it is well formed. */
function conditionProblem(condition: unknown): string | undefined {
	const isList = Array.isArray(condition)
	if (isList) {
		if (condition.length === 0) {
			return 'an empty list matches nothing — list at least one value'
		}
		const allScalars = condition.every(isScalar)
		if (!allScalars) {
			return 'a list holds strings, finite numbers, booleans or null only'
		}
		return undefined
	}
	if (!isPlainObject(condition)) {
		return "is a list of values, { 'anything-but': [...] } or { exists: boolean }"
	}
	const keys = Object.keys(condition)
	if (keys.length !== 1) {
		return "takes one operator — a list of values, { 'anything-but': [...] } or { exists: boolean }"
	}
	if (keys[0] === 'exists') {
		return typeof condition.exists === 'boolean'
			? undefined
			: '{ exists } is true or false'
	}
	if (keys[0] === 'anything-but') {
		const values = condition['anything-but']
		const isValuesList = Array.isArray(values)
		if (!isValuesList || values.length === 0) {
			return "{ 'anything-but' } takes a non-empty list"
		}
		const allStrings = values.every((value) => typeof value === 'string')
		const allNumbers = values.every(
			(value) => typeof value === 'number' && Number.isFinite(value),
		)
		if (!allStrings && !allNumbers) {
			return "{ 'anything-but' } takes strings only or finite numbers only — EventBridge refuses a mixed list"
		}
		return undefined
	}
	return `unknown operator '${keys[0]}' — a list of values, { 'anything-but': [...] } or { exists: boolean }`
}

/**
 * The object shape of a Zod schema, when it has one: a `z.object`, or a
 * pipe out of one (`z.object(…).transform(…)`). `undefined` for any other
 * schema — its fields are then the type's to check, not the runtime's.
 */
function shapeOf(schema: unknown): Record<string, unknown> | undefined {
	const candidate = schema as
		| {
				def?: {
					in?: unknown
				}
				shape?: unknown
		  }
		| undefined
	if (isPlainObject(candidate?.shape)) {
		return candidate.shape
	}
	const input = candidate?.def?.in
	if (input && input !== schema) {
		return shapeOf(input)
	}
	return undefined
}

/** What the runtime reads of one field's schema. */
type FieldShape = {
	/** `.default()`, `.prefault()` or `.catch()` somewhere around it. */
	defaulted: boolean
	/** It accepts `undefined`: `.optional()`, or a union with `z.undefined()`. */
	optional: boolean
	/** Its published value is a JSON scalar, or a list of them. */
	scalar: boolean
}

/** A Zod schema's definition (`_zod.def`, the documented way to walk one). */
function defOf(schema: unknown):
	| ({
			type?: string
	  } & Record<string, unknown>)
	| undefined {
	const candidate = schema as
		| {
				_zod?: {
					def?: unknown
				}
				def?: unknown
		  }
		| undefined
	const def = candidate?._zod?.def ?? candidate?.def
	return isPlainObject(def) ? def : undefined
}

/** Zod types whose published value is a JSON scalar. */
const SCALAR_TYPES: ReadonlySet<string> = new Set([
	'boolean',
	'enum',
	'null',
	'number',
	'string',
	'template_literal',
])

/** Wrappers that change neither presence nor the published value's type. */
const TRANSPARENT_TYPES: ReadonlySet<string> = new Set([
	'nonoptional',
	'nullable',
	'readonly',
])

/** Wrappers that put a value in place of a missing one. */
const DEFAULTING_TYPES: ReadonlySet<string> = new Set([
	'catch',
	'default',
	'prefault',
])

/**
 * Reads a field's schema as the wire sees it: the published value (a
 * pipe's input, never its output), whether the field may be missing or
 * defaulted, and whether its value is a leaf a pattern matches. Anything
 * this does not know (`any`, `unknown`, `lazy`, a custom type) is no
 * scalar: refused rather than guessed.
 */
function fieldShapeOf(schema: unknown, depth = 0): FieldShape {
	const unknownShape: FieldShape = {
		defaulted: false,
		optional: false,
		scalar: false,
	}
	const def = defOf(schema)
	if (!def || depth > 32) {
		return unknownShape
	}
	const type = def.type ?? ''
	if (SCALAR_TYPES.has(type)) {
		return {
			...unknownShape,
			scalar: true,
		}
	}
	if (type === 'literal') {
		const values = Array.isArray(def.values) ? def.values : []
		return {
			...unknownShape,
			scalar: values.length > 0 && values.every(isScalar),
		}
	}
	if (type === 'undefined') {
		return {
			...unknownShape,
			optional: true,
		}
	}
	if (TRANSPARENT_TYPES.has(type)) {
		return fieldShapeOf(def.innerType, depth + 1)
	}
	if (type === 'optional') {
		return {
			...fieldShapeOf(def.innerType, depth + 1),
			optional: true,
		}
	}
	if (DEFAULTING_TYPES.has(type)) {
		return {
			...fieldShapeOf(def.innerType, depth + 1),
			defaulted: true,
		}
	}
	if (type === 'pipe') {
		return fieldShapeOf(def.in, depth + 1)
	}
	if (type === 'array') {
		const element = fieldShapeOf(def.element, depth + 1)
		return {
			...element,
			// a list's items are matched; a missing item is no item
			optional: false,
			scalar: element.scalar && !element.optional,
		}
	}
	if (type === 'union') {
		const options = (Array.isArray(def.options) ? def.options : []).map(
			(option) => fieldShapeOf(option, depth + 1),
		)
		const valued = options.filter(
			(option) => option.scalar || option.defaulted || !option.optional,
		)
		return {
			defaulted: options.some((option) => option.defaulted),
			optional: options.some((option) => option.optional),
			scalar: valued.length > 0 && valued.every((option) => option.scalar),
		}
	}
	return unknownShape
}

/**
 * Why a field of one event cannot carry this condition, or `undefined`.
 * The rule matches the payload as published, the handler reads it parsed:
 * a filter is refused wherever the two can disagree.
 */
function fieldProblem(
	field: FieldShape,
	condition: WhereCondition,
): string | undefined {
	if (!field.scalar) {
		return 'is not a scalar (string, number, boolean, null, an enum or a literal) or a list of them — an object, a Date or a bigint is no leaf a rule matches'
	}
	if (field.defaulted) {
		return 'has a default — a publisher that omits it sends no value, so the rule drops the event the handler would receive with the default. Make it required in the event, or filter on another field'
	}
	if (field.optional) {
		const isExists = !isValueList(condition) && 'exists' in condition
		if (isExists) {
			return "is optional — a field set to undefined is published as null (present) and one left out is absent, while the handler reads both as undefined; { exists } would tell them apart. Use a list of values or { 'anything-but' }"
		}
		const listsNull = isValueList(condition) && condition.includes(null)
		if (listsNull) {
			return 'is optional — a field set to undefined is published as null and would match [null], while the handler reads it as undefined. Make it required and nullable to filter on null'
		}
	}
	return undefined
}

/**
 * Checks a handler's `where` and returns it with its fields sorted — the
 * rule is generated from it, and a deterministic order keeps `generate
 * --check` byte-identical. The types refuse all of this already; the
 * runtime check is for a caller the types did not reach (plain JavaScript,
 * an `as`). Where the event's schema is an object (or a pipe out of one),
 * each field is read off it and refused when the rule and the handler could
 * disagree about it: a field it does not declare, a field that is no scalar,
 * a field with a default, `exists` or `null` on an optional field.
 *
 * @throws naming the handler's source and the field.
 */
export function checkWhere(
	source: string,
	where: unknown,
	events: readonly EventContract[],
): HandlerWhere {
	if (!isPlainObject(where)) {
		throw new Error(
			`@Handler('${source}') { where } is an object of field → condition`,
		)
	}
	const fields = Object.keys(where).sort()
	if (fields.length === 0) {
		throw new Error(
			`@Handler('${source}') { where } names at least one field — leave it out to take every event`,
		)
	}
	const checked: Record<string, WhereCondition> = {}
	for (const field of fields) {
		if (field === '' || RESERVED_FIELD.test(field)) {
			throw new Error(
				`@Handler('${source}') { where } field '${field}' — a field name with '.' or a leading '$' is a path or an operator to EventBridge`,
			)
		}
		const problem = conditionProblem(where[field])
		if (problem) {
			throw new Error(
				`@Handler('${source}') { where } field '${field}': ${problem}`,
			)
		}
		for (const event of events) {
			const shape = shapeOf(event.schema)
			if (!shape) {
				continue
			}
			if (!Object.hasOwn(shape, field)) {
				throw new Error(
					`@Handler('${source}') { where } field '${field}' is not in the payload of '${event.name}' — every event of the handler must have it`,
				)
			}
			const fieldIssue = fieldProblem(
				fieldShapeOf(shape[field]),
				where[field] as WhereCondition,
			)
			if (fieldIssue) {
				throw new Error(
					`@Handler('${source}') { where } field '${field}' of '${event.name}' ${fieldIssue}`,
				)
			}
		}
		checked[field] = where[field] as WhereCondition
	}
	return Object.freeze(checked)
}

/** `Array.isArray` does not narrow a readonly tuple out of a union. */
function isValueList(
	condition: WhereCondition,
): condition is NonEmpty<WhereScalar> {
	return Array.isArray(condition)
}

/** One condition in EventBridge's spelling: a pattern field's value list. */
function patternValuesOf(condition: WhereCondition): unknown[] {
	if (isValueList(condition)) {
		return [
			...condition,
		]
	}
	if ('exists' in condition) {
		return [
			{
				exists: condition.exists,
			},
		]
	}
	return [
		{
			'anything-but': [
				...condition['anything-but'],
			],
		},
	]
}

/**
 * The `detail` of an event pattern for a `where`: each field under the
 * envelope's path ({@link WHERE_DETAIL_PATH}), in EventBridge's spelling.
 *
 * @example
 * ```ts
 * whereDetailPattern({ intent: ['event_ticket'] })
 * // → { json: { data: { intent: ['event_ticket'] } } }
 * ```
 */
export function whereDetailPattern(
	where: HandlerWhere,
): Record<string, unknown> {
	const data: Record<string, unknown> = {}
	for (const field of Object.keys(where).sort()) {
		data[field] = patternValuesOf(where[field])
	}
	let pattern: Record<string, unknown> = data
	for (const key of [
		...WHERE_DETAIL_PATH,
	].reverse()) {
		pattern = {
			[key]: pattern,
		}
	}
	return pattern
}

/**
 * The leaf values a field carries, as EventBridge reads them on the wire: a
 * scalar is one, an array is its items (nested arrays flattened), an empty
 * array is none — the field is absent. An object is no leaf. `undefined` is
 * `null`: superjson writes a field set to `undefined` as `null` in its
 * `json` (the type rides in `meta`), so the rule sees the field present.
 */
function leavesOf(value: unknown): WhereScalar[] {
	if (value === undefined) {
		return [
			null,
		]
	}
	const isArray = Array.isArray(value)
	if (isArray) {
		return value.flatMap(leavesOf)
	}
	return isScalar(value)
		? [
				value,
			]
		: []
}

function matchesCondition(
	condition: WhereCondition,
	leaves: readonly WhereScalar[],
): boolean {
	if (isValueList(condition)) {
		// an array field matches when any item is any of the values
		return leaves.some((leaf) => condition.includes(leaf))
	}
	if ('exists' in condition) {
		return condition.exists === leaves.length > 0
	}
	const excluded: readonly unknown[] = condition['anything-but']
	// `null` is no value `anything-but` matches, as on EventBridge
	return leaves.some((leaf) => leaf !== null && !excluded.includes(leaf))
}

/**
 * Whether a payload matches a `where`, by the rule's semantics: every field
 * matches its condition. What the bus decides for the rule, the runtime
 * decides again for a record that reached the function without it. A
 * payload that is not an object matches nothing.
 */
export function matchesWhere(where: HandlerWhere, payload: unknown): boolean {
	if (!isPlainObject(payload)) {
		return false
	}
	return Object.keys(where).every((field) =>
		matchesCondition(
			where[field],
			// a key the payload lacks is absent; one set to undefined is not
			Object.hasOwn(payload, field) ? leavesOf(payload[field]) : [],
		),
	)
}
