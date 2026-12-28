import type {
	StreamAttributeType,
	StreamTable,
	TableChange,
	TableRecord,
} from '@/workers/stream/stream.types.js'

type Row = Record<string, unknown>

function isMap(value: unknown): value is Row {
	if (typeof value !== 'object' || value === null) {
		return false
	}
	const isArray = Array.isArray(value)
	if (isArray) {
		return false
	}
	return !(value instanceof Set) && !(value instanceof Uint8Array)
}

const CHECKS: Record<StreamAttributeType, (value: unknown) => boolean> = {
	binary: (value) => value instanceof Uint8Array,
	boolean: (value) => typeof value === 'boolean',
	list: (value) => Array.isArray(value),
	map: isMap,
	number: (value) => {
		if (typeof value !== 'number') {
			return false
		}
		return Number.isFinite(value)
	},
	string: (value) => typeof value === 'string',
}

function kindOf(value: unknown): string {
	if (value === null) {
		return 'null'
	}
	const isArray = Array.isArray(value)
	if (isArray) {
		return 'list'
	}
	if (value instanceof Set) {
		return 'set'
	}
	if (value instanceof Uint8Array) {
		return 'binary'
	}
	return typeof value === 'object' ? 'map' : typeof value
}

/**
 * The item reduced to the table's declared attributes, each decoded and
 * checked against its declared type. Undeclared attributes are never decoded
 * and dropped, as a schema parse drops unknown keys; a `NULL` in an optional
 * attribute reads as absent.
 * Every problem is listed, so one failure names everything wrong with the item.
 */
function validate(
	table: StreamTable,
	image: Row,
	label: string,
	decode: TableRecord['decode'],
): Row {
	const row: Row = {}
	const problems: string[] = []

	for (const [name, attribute] of Object.entries(table.attributes)) {
		let value: unknown
		try {
			value = image[name] === undefined ? undefined : decode(image[name])
		} catch (error) {
			problems.push(`"${name}": ${(error as Error).message}`)
			continue
		}
		if (value === undefined || value === null) {
			if (!attribute.__optional) {
				problems.push(`"${name}" is missing`)
			}
			continue
		}
		const matchesDeclaredType = CHECKS[attribute.__type](value)
		if (!matchesDeclaredType) {
			problems.push(
				`"${name}" must be ${attribute.__type}, got ${kindOf(value)}`,
			)
			continue
		}
		row[name] = value
	}

	if (problems.length > 0) {
		throw new Error(
			`table "${table.name}" ${label} does not match its declaration: ${problems.join('; ')}`,
		)
	}
	return row
}

function equal(left: unknown, right: unknown): boolean {
	const isSameValue = Object.is(left, right)
	if (isSameValue) {
		return true
	}
	if (left instanceof Uint8Array && right instanceof Uint8Array) {
		if (left.length !== right.length) {
			return false
		}
		return left.every((byte, index) => byte === right[index])
	}
	if (left instanceof Set && right instanceof Set) {
		if (left.size !== right.size) {
			return false
		}
		return [
			...left,
		].every((item) =>
			[
				...right,
			].some((other) => equal(item, other)),
		)
	}
	const leftIsArray = Array.isArray(left)
	if (leftIsArray) {
		const rightIsArray = Array.isArray(right)
		if (rightIsArray) {
			if (left.length !== right.length) {
				return false
			}
			return left.every((item, index) => equal(item, right[index]))
		}
	}
	const leftIsMap = isMap(left)
	if (leftIsMap) {
		const rightIsMap = isMap(right)
		if (rightIsMap) {
			const keys = Object.keys(left)
			const rightKeyCount = Object.keys(right).length
			if (keys.length !== rightKeyCount) {
				return false
			}
			return keys.every((key) => {
				const rightHasKey = Object.hasOwn(right, key)
				if (!rightHasKey) {
					return false
				}
				return equal(left[key], right[key])
			})
		}
	}
	return false
}

function keyOf(table: StreamTable, record: TableRecord): Row {
	const key: Row = {}
	for (const name of [
		table.key.partition,
		table.key.sort,
	]) {
		if (name === undefined) {
			continue
		}
		if (record.key[name] === undefined) {
			throw new Error(
				`table "${table.name}" stream record has no key attribute "${name}" — is this the table's stream?`,
			)
		}
		try {
			key[name] = record.decode(record.key[name])
		} catch (error) {
			throw new Error(
				`table "${table.name}" key attribute "${name}": ${(error as Error).message}`,
			)
		}
	}
	return key
}

function image(
	table: StreamTable,
	record: TableRecord,
	which: 'NewImage' | 'OldImage',
): Row {
	const value = which === 'NewImage' ? record.after : record.before
	if (!value) {
		throw new Error(
			`table "${table.name}" stream record has no ${which} — the stream must be NEW_AND_OLD_IMAGES`,
		)
	}
	return validate(
		table,
		value,
		which === 'NewImage' ? 'after' : 'before',
		record.decode,
	)
}

/**
 * Turns a decoded stream record into the {@link TableChange} the handler
 * receives. Returns `null` for an update that changed no declared attribute
 * (only metadata) — the handler never sees it. Throws when the record does
 * not match the table, which fails that record only.
 */
export function toTableChange(
	table: StreamTable,
	record: TableRecord,
): TableChange<Row, string> | null {
	const key = keyOf(table, record)
	const base = {
		at: record.at,
		key,
		sequence: record.sequence,
	}

	if (record.type === 'created') {
		return {
			...base,
			after: image(table, record, 'NewImage'),
			type: 'created',
		}
	}

	if (record.type === 'deleted') {
		return {
			...base,
			before: image(table, record, 'OldImage'),
			reason: record.expired ? 'expired' : 'removed',
			type: 'deleted',
		}
	}

	const before = image(table, record, 'OldImage')
	const after = image(table, record, 'NewImage')
	const changed = Object.keys(table.attributes).filter(
		(name) => !equal(before[name], after[name]),
	)

	if (changed.length === 0) {
		return null
	}

	return {
		...base,
		after,
		before,
		changed,
		type: 'updated',
	}
}
