import type {
	AttributeValue,
	DynamoDBStreamRecord,
} from '@/workers/aws/aws.types.js'
import type {
	TableChangeType,
	TableRecord,
} from '@/workers/stream/stream.types.js'

/** Who DynamoDB names as the actor of a TTL delete. */
const TIME_TO_LIVE_PRINCIPAL = 'dynamodb.amazonaws.com'

const CHANGE_OF: Record<string, TableChangeType> = {
	INSERT: 'created',
	MODIFY: 'updated',
	REMOVE: 'deleted',
}

function binary(value: string | Uint8Array): Uint8Array {
	return typeof value === 'string'
		? new Uint8Array(Buffer.from(value, 'base64'))
		: value
}

/** The significant digits of a number string: no sign, point, exponent, or leading/trailing zeros. */
function significant(value: string): string {
	return value
		.split(/[eE]/)[0]
		.replace(/[-+.]/g, '')
		.replace(/^0+/, '')
		.replace(/0+$/, '')
}

function number(value: string): number {
	const parsed = Number(value)
	const isFiniteNumber = Number.isFinite(parsed)
	if (!isFiniteNumber) {
		throw new Error(`DynamoDB number "${value}" is not a finite number`)
	}
	// a JavaScript number holds 15–17 significant digits; DynamoDB holds 38 —
	// rounding silently would hand the handler a value nobody wrote
	const isInteger = Number.isInteger(parsed)
	if (isInteger) {
		const isSafeInteger = Number.isSafeInteger(parsed)
		if (!isSafeInteger) {
			throw new Error(
				`DynamoDB number "${value}" is beyond Number.MAX_SAFE_INTEGER`,
			)
		}
	}
	const digits = significant(value)
	if (digits.length > 15) {
		const heldDigits = significant(
			parsed.toPrecision(Math.min(digits.length, 100)),
		)
		if (heldDigits !== digits) {
			throw new Error(
				`DynamoDB number "${value}" has more digits than a JavaScript number holds`,
			)
		}
	}
	return parsed
}

/**
 * One DynamoDB `AttributeValue` as a plain value — the same mapping as
 * `@aws-sdk/util-dynamodb`'s `unmarshall`: sets become `Set`, binary becomes
 * `Uint8Array`, numbers become `number` (refusing one that would lose
 * precision).
 */
export function unmarshallValue(value: AttributeValue): unknown {
	if ('S' in value) {
		return value.S
	}
	if ('N' in value) {
		return number(value.N)
	}
	if ('BOOL' in value) {
		return value.BOOL
	}
	if ('NULL' in value) {
		return null
	}
	if ('M' in value) {
		return unmarshall(value.M)
	}
	if ('L' in value) {
		return value.L.map(unmarshallValue)
	}
	if ('SS' in value) {
		return new Set(value.SS)
	}
	if ('NS' in value) {
		return new Set(value.NS.map(number))
	}
	if ('B' in value) {
		return binary(value.B)
	}
	if ('BS' in value) {
		return new Set(value.BS.map(binary))
	}
	const attributeTypes = Object.keys(value).join(', ')
	throw new Error(
		`Unknown DynamoDB attribute type: ${attributeTypes || '(none)'}`,
	)
}

/** A DynamoDB item (`Record<string, AttributeValue>`) as a plain object. */
export function unmarshall(
	item: Record<string, AttributeValue>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(item).map(([name, value]) => [
			name,
			unmarshallValue(value),
		]),
	)
}

/**
 * A raw stream record as a {@link TableRecord}. The images stay encoded:
 * `toTableChange` decodes only the table's declared attributes and key, so an
 * undeclared attribute no JavaScript value can hold never fails the record.
 * Throws when the record itself is malformed: the factory counts that as a
 * failure of this record.
 */
export function toTableRecord(record: DynamoDBStreamRecord): TableRecord {
	const type = record.eventName ? CHANGE_OF[record.eventName] : undefined
	if (!type) {
		throw new Error(`Unknown DynamoDB stream eventName "${record.eventName}"`)
	}
	const data = record.dynamodb ?? {}
	if (!data.SequenceNumber) {
		throw new Error('DynamoDB stream record without SequenceNumber')
	}
	const seconds = data.ApproximateCreationDateTime
	const missingCreationTime =
		'DynamoDB stream record without ApproximateCreationDateTime'
	if (typeof seconds !== 'number') {
		throw new Error(missingCreationTime)
	}
	const isFiniteSeconds = Number.isFinite(seconds)
	if (!isFiniteSeconds) {
		throw new Error(missingCreationTime)
	}

	return {
		...(data.NewImage && {
			after: data.NewImage,
		}),
		at: new Date(seconds * 1000),
		...(data.OldImage && {
			before: data.OldImage,
		}),
		decode: (value) => unmarshallValue(value as AttributeValue),
		expired:
			type === 'deleted' &&
			record.userIdentity?.type === 'Service' &&
			record.userIdentity.principalId === TIME_TO_LIVE_PRINCIPAL,
		key: data.Keys ?? {},
		sequence: data.SequenceNumber,
		type,
	}
}
