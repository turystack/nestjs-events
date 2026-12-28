import type { HandlerDeduplication } from '@/workers/workers.deduplication.js'

/** The attribute types a DynamoDB table declares (`@turystack/nestjs-database`). */
export type StreamAttributeType =
	| 'binary'
	| 'boolean'
	| 'list'
	| 'map'
	| 'number'
	| 'string'

/**
 * A DynamoDB table definition, as `materializeDynamoSchema`
 * (`@turystack/nestjs-database/dynamodb`) returns it. Structural on purpose:
 * the workers runtime reads the declaration without depending on the
 * database package.
 */
export type StreamTable = {
	readonly attributes: Readonly<
		Record<
			string,
			{
				readonly __optional: boolean
				readonly __type: StreamAttributeType
			}
		>
	>
	readonly key: {
		readonly partition: string
		readonly sort?: string
	}
	/** The table's logical name — the key it was declared under. */
	readonly name: string
}

/** `@Handler('dynamodb-stream')` options. */
export type StreamHandlerOptions<Tbl extends StreamTable = StreamTable> = {
	/** The table whose stream invokes the handler. */
	table: Tbl
	/** Turns the delivery deduplication off — see {@link HandlerDeduplication}. */
	deduplication?: HandlerDeduplication
}

type ValueOf<TType extends StreamAttributeType> = TType extends 'binary'
	? Uint8Array
	: TType extends 'boolean'
		? boolean
		: TType extends 'list'
			? unknown[]
			: TType extends 'map'
				? Record<string, unknown>
				: TType extends 'number'
					? number
					: string

type Attributes<Tbl extends StreamTable> = Tbl['attributes']

type RequiredKeys<Tbl extends StreamTable> = {
	[K in keyof Attributes<Tbl>]: Attributes<Tbl>[K]['__optional'] extends true
		? never
		: K
}[keyof Attributes<Tbl>]

type OptionalKeys<Tbl extends StreamTable> = {
	[K in keyof Attributes<Tbl>]: Attributes<Tbl>[K]['__optional'] extends true
		? K
		: never
}[keyof Attributes<Tbl>]

/** The row a table holds, inferred from its declared attributes. */
export type RowOf<Tbl extends StreamTable> = {
	[K in RequiredKeys<Tbl>]: ValueOf<Attributes<Tbl>[K]['__type']>
} & {
	[K in OptionalKeys<Tbl>]?: ValueOf<Attributes<Tbl>[K]['__type']>
}

/** The attribute names of a table's key: partition, and sort when it has one. */
export type KeyOf<Tbl extends StreamTable> =
	| Tbl['key']['partition']
	| (Tbl['key'] extends {
			readonly sort?: infer S
	  }
			? Extract<S, string>
			: never)

/** Which writes a stream handler receives. */
export type TableChangeType = 'created' | 'deleted' | 'updated'

/**
 * The key fields of the changed item. Without `K` (a hand-written
 * `TableChange<Order>`) every field is optional, so the type a decorator
 * infers — with the exact key — still satisfies it.
 */
export type TableKey<T, K extends keyof T = never> = [
	K,
] extends [
	never,
]
	? Partial<T>
	: Pick<T, K>

/**
 * One write to a table, as a `dynamodb-stream` handler receives it. `before`
 * and `after` are plain values validated by the table's declaration; `changed`
 * lists the declared fields an update changed. `sequence` is the stream's
 * order within the item's key — the natural idempotency key.
 */
export type TableChange<T, K extends keyof T = never> =
	| {
			after: T
			at: Date
			key: TableKey<T, K>
			sequence: string
			type: 'created'
	  }
	| {
			after: T
			at: Date
			before: T
			changed: (keyof T)[]
			key: TableKey<T, K>
			sequence: string
			type: 'updated'
	  }
	| {
			at: Date
			before: T
			key: TableKey<T, K>
			/** `'expired'` when DynamoDB's TTL deleted the item, `'removed'` when the app did. */
			reason: 'expired' | 'removed'
			sequence: string
			type: 'deleted'
	  }

/** The change for a table, keyed by its declared key. */
export type TableChangeOf<Tbl extends StreamTable> = TableChange<
	RowOf<Tbl>,
	KeyOf<Tbl> & keyof RowOf<Tbl>
>

/**
 * A stream record as the adapter hands it over: the change type, time and
 * sequence read off the provider's format (`INSERT`/`MODIFY`/`REMOVE`,
 * `userIdentity`), the images and key still in the provider's encoding
 * (DynamoDB `AttributeValue`s). `toTableChange` decodes only what the table
 * declares, so an undeclared attribute never fails the record.
 */
export type TableRecord = {
	/** The new image, attribute values still encoded. */
	after?: Record<string, unknown>
	at: Date
	/** The old image, attribute values still encoded. */
	before?: Record<string, unknown>
	/** Decodes one encoded attribute value; throws when it cannot. */
	decode: (value: unknown) => unknown
	/** Deleted by the database itself (DynamoDB TTL), not by the app. */
	expired: boolean
	/** The key attributes, values still encoded. */
	key: Record<string, unknown>
	sequence: string
	type: TableChangeType
}
