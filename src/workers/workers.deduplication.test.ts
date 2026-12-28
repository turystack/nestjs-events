import { describe, expect, it, vi } from 'vitest'

import type { ParsedRecord } from '@/workers/workers.adapter.interface.js'
import {
	checkDeduplication,
	DEDUPLICATION_LEASE_MARGIN_MILLISECONDS,
	DEDUPLICATION_TIME_TO_LIVE_SECONDS,
	DEFAULT_FUNCTION_TIMEOUT_SECONDS,
	deduplicationKeyOf,
	deduplicationLeaseOf,
	FUNCTION_TIMEOUT_ENV,
	IDEMPOTENCY_TABLE_PARTITION_KEY,
	IDEMPOTENCY_TABLE_TTL_ATTRIBUTE,
	type IdempotencyLibrary,
	resolveDeduplicator,
} from '@/workers/workers.deduplication.js'
import type { HandlerMetadata } from '@/workers/workers.types.js'

const metadata = (patch: Partial<HandlerMetadata> = {}): HandlerMetadata => ({
	source: 'eventbridge-sqs',
	...patch,
})

const key = (record: ParsedRecord, source: string, patch = {}) =>
	deduplicationKeyOf({
		handler: 'SendEmailHandler',
		metadata: metadata(patch),
		record,
		source,
	})

describe('checkDeduplication', () => {
	it('accepts nothing, or off with a reason', () => {
		expect(() => checkDeduplication('schedule', undefined)).not.toThrow()
		expect(() =>
			checkDeduplication('schedule', {
				disabled: 'upserts absolute state',
			}),
		).not.toThrow()
	})

	it.each([
		{},
		{
			disabled: '',
		},
		{
			disabled: '   ',
		},
		{
			disabled: true,
		},
		false,
	])('refuses %j: off needs its reason', (value) => {
		expect(() => checkDeduplication('schedule', value)).toThrow(
			/turns deduplication off only with its reason/,
		)
	})
})

describe('deduplicationKeyOf', () => {
	it('keys an e-mail request by its identifier alone: two templates sharing one are one delivery', () => {
		const request = (template: string) =>
			key(
				{
					body: {
						identifier: 'otp-1',
						locale: 'en',
						properties: {},
						template,
						to: [
							'bia@acme.test',
						],
					},
					deliveryId: `eb-${template}`,
					eventName: 'turystack.email.requested',
					recordId: `msg-${template}`,
				},
				'eventbridge-sqs',
			)

		expect(request('iam.code')).toBe(
			'SendEmailHandler:turystack.email.requested:otp-1',
		)
		expect(request('iam.invitation')).toBe(request('iam.code'))
	})

	it('keys a published event by handler, event name and the identifier from the fact', () => {
		expect(
			key(
				{
					body: {
						identifier: 'role-1:2026-12-06T10:00:00.000Z',
					},
					deliveryId: 'eb-1',
					eventName: 'iam.role_created',
					recordId: 'msg-1',
				},
				'eventbridge-sqs',
			),
		).toBe('SendEmailHandler:iam.role_created:role-1:2026-12-06T10:00:00.000Z')
		expect(
			key(
				{
					body: {
						identifier: 7,
					},
				},
				'eventbridge',
				{
					event: 'iam.role_created',
				},
			),
		).toBe('SendEmailHandler:iam.role_created:7')
	})

	it('falls back to the bus event id for a payload with no identifier, and to nothing without one', () => {
		expect(
			key(
				{
					body: {},
					deliveryId: 'eb-1',
					eventName: 'x.y_created',
					recordId: 'msg-1',
				},
				'eventbridge-sqs',
			),
		).toBe('SendEmailHandler:x.y_created:delivery:eb-1')
		expect(
			key(
				{
					body: 'raw',
				},
				'eventbridge-sqs',
			),
		).toBeUndefined()
	})

	it('keys a schedule by its execution, a stream record by its table and sequence, an S3 record by its event', () => {
		expect(
			key(
				{
					body: {},
					recordId: 'exec-1',
				},
				'schedule',
			),
		).toBe('SendEmailHandler:schedule:exec-1')
		expect(
			key(
				{
					body: {},
					recordId: '000123',
				},
				'dynamodb-stream',
				{
					table: {
						attributes: {},
						key: {
							partition: 'id',
						},
						name: 'order',
					},
				},
			),
		).toBe('SendEmailHandler:dynamodb-stream:order:000123')
		expect(
			key(
				{
					body: {},
					deliveryId: 'eb-9',
					recordId: 'msg-9',
				},
				's3',
			),
		).toBe('SendEmailHandler:s3:eb-9')
		expect(
			key(
				{
					body: {},
				},
				'schedule',
			),
		).toBeUndefined()
	})
})

describe('deduplicationLeaseOf', () => {
	const margin = DEDUPLICATION_LEASE_MARGIN_MILLISECONDS
	const remainingOf = (milliseconds: number) => ({
		getRemainingTimeInMillis: () => milliseconds,
	})

	it('outlives the invocation by the margin when the stack declared no timeout', () => {
		expect(deduplicationLeaseOf(remainingOf(29_000), {})).toBe(29_000 + margin)
	})

	it('keeps the remaining time when it is within the declared timeout', () => {
		expect(
			deduplicationLeaseOf(remainingOf(29_000), {
				[FUNCTION_TIMEOUT_ENV]: '90',
			}),
		).toBe(29_000 + margin)
	})

	it('never outlives the declared timeout, whatever deadline the runtime reports', () => {
		expect(
			deduplicationLeaseOf(remainingOf(900_000), {
				[FUNCTION_TIMEOUT_ENV]: '90',
			}),
		).toBe(90_000 + margin)
	})

	it('falls back to the declared timeout with no usable context', () => {
		expect(
			deduplicationLeaseOf(undefined, {
				[FUNCTION_TIMEOUT_ENV]: '30',
			}),
		).toBe(30_000 + margin)
		expect(
			deduplicationLeaseOf(remainingOf(Number.NaN), {
				[FUNCTION_TIMEOUT_ENV]: '30',
			}),
		).toBe(30_000 + margin)
	})

	it('falls back to the default function timeout with neither context nor a valid declared one', () => {
		expect(deduplicationLeaseOf(undefined, {})).toBe(
			DEFAULT_FUNCTION_TIMEOUT_SECONDS * 1_000 + margin,
		)
		expect(
			deduplicationLeaseOf(remainingOf(0), {
				[FUNCTION_TIMEOUT_ENV]: 'ninety',
			}),
		).toBe(DEFAULT_FUNCTION_TIMEOUT_SECONDS * 1_000 + margin)
	})
})

/**
 * A deduplicação real (nestjs-idempotency, store em memória) sobre um relógio
 * controlado: o que acontece com a chave quando uma tentativa morre no
 * timeout, quando ainda está viva e quando o handler falha.
 */
describe('a delivery redelivered after its attempt died, is alive or failed', () => {
	const timeoutSeconds = 90
	const environment = {
		[FUNCTION_TIMEOUT_ENV]: String(timeoutSeconds),
	}

	async function realDeduplicator() {
		const library = await import('@turystack/nestjs-idempotency')
		let now = 1_000_000
		const store = new library.MemoryIdempotencyStore({
			now: () => now,
			sleep: async () => undefined,
		})
		const deduplicator = await resolveDeduplicator(
			{
				VITEST: 'true',
			},
			async () => ({
				...library,
				createIdempotencyStore: async () => store,
			}),
		)
		return {
			advance: (milliseconds: number) => {
				now += milliseconds
			},
			deduplicator,
		}
	}

	// o runtime de um emulador sem deadline: o context promete 15 minutos
	const lease = deduplicationLeaseOf(
		{
			getRemainingTimeInMillis: () => 900_000,
		},
		environment,
	)

	it('takes the key over once the dead attempt’s claim expired, within the queue visibility', async () => {
		const { advance, deduplicator } = await realDeduplicator()
		// a primeira tentativa morre no timeout: a operação nunca termina
		void deduplicator.run('k', () => new Promise<void>(() => undefined), lease)
		const redelivered = vi.fn(async () => undefined)

		advance(lease + 1)

		expect(lease).toBeLessThan(timeoutSeconds * 6 * 1_000)
		expect(await deduplicator.run('k', redelivered, lease)).toBe(true)
		expect(redelivered).toHaveBeenCalledTimes(1)
	})

	it('still answers in flight while the attempt’s claim is alive', async () => {
		const { advance, deduplicator } = await realDeduplicator()
		void deduplicator.run('k', () => new Promise<void>(() => undefined), lease)
		const redelivered = vi.fn(async () => undefined)

		advance(lease - 1)

		await expect(
			deduplicator.run('k', redelivered, lease),
		).rejects.toMatchObject({
			code: 'idempotency.in_flight',
			key: 'k',
			message: 'An operation with this idempotency key is still in progress.',
			name: 'IdempotencyInFlightError',
			statusCode: 409,
		})
		expect(redelivered).not.toHaveBeenCalled()
	})

	it('releases the claim when the handler fails, so the redelivery runs at once', async () => {
		const { deduplicator } = await realDeduplicator()
		const failure = new Error('handler failed')
		const redelivered = vi.fn(async () => undefined)

		await expect(
			deduplicator.run(
				'k',
				async () => {
					throw failure
				},
				lease,
			),
		).rejects.toBe(failure)

		expect(await deduplicator.run('k', redelivered, lease)).toBe(true)
		expect(redelivered).toHaveBeenCalledTimes(1)
	})
})

function fakeLibrary() {
	const stores: unknown[] = []
	const runs: unknown[][] = []
	const done = new Set<string>()
	const library: IdempotencyLibrary = {
		createIdempotencyStore: vi.fn(async (options) => {
			stores.push(options)
			return options
		}),
		IdempotencyService: class {
			constructor(...args: unknown[]) {
				runs.push(args)
			}
			async run(
				runKey: string,
				operation: () => Promise<void>,
				options: unknown,
			) {
				runs.push([
					runKey,
					options,
				])
				if (done.has(runKey)) {
					return undefined
				}
				await operation()
				done.add(runKey)
				return undefined
			}
		},
	}
	return {
		library,
		runs,
		stores,
	}
}

describe('resolveDeduplicator', () => {
	it('uses the table the stack injected, through the emulator only when one is set', async () => {
		const { library, stores } = fakeLibrary()

		const deduplicator = await resolveDeduplicator(
			{
				AWS_REGION: 'us-east-1',
				IDEMPOTENCY_TABLE_NAME: 'dev-acme-idempotency-table',
			},
			async () => library,
		)
		await resolveDeduplicator(
			{
				AWS_ENDPOINT_URL: 'http://floci:4566',
				IDEMPOTENCY_TABLE_NAME: 'local-acme-idempotency-table',
			},
			async () => library,
		)

		expect(deduplicator.store).toBe('dynamodb dev-acme-idempotency-table')
		expect(stores).toEqual([
			{
				adapter: 'dynamodb',
				dynamodb: {
					region: 'us-east-1',
					tableName: 'dev-acme-idempotency-table',
				},
			},
			{
				adapter: 'dynamodb',
				dynamodb: {
					endpoint: 'http://floci:4566',
					tableName: 'local-acme-idempotency-table',
				},
			},
		])
	})

	it.each([
		'local-acme-idempotency-table',
		'e2e-acme-idempotency-table',
	])(
		'refuses the emulator stage’s table %s with no emulator: never AWS',
		async (table) => {
			const { library } = fakeLibrary()
			await expect(
				resolveDeduplicator(
					{
						AWS_ENDPOINT_URL: 'https://dynamodb.us-east-1.amazonaws.com',
						IDEMPOTENCY_TABLE_NAME: table,
					},
					async () => library,
				),
			).rejects.toThrow(/local emulator's table, but no emulator is set/)
		},
	)

	it('keeps memory to a test runner, and refuses to boot without the table anywhere else', async () => {
		const { library, stores } = fakeLibrary()
		const deduplicator = await resolveDeduplicator(
			{
				VITEST: 'true',
			},
			async () => library,
		)
		expect(deduplicator.store).toBe('memory')
		expect(stores).toEqual([
			{
				adapter: 'memory',
			},
		])
		await expect(
			resolveDeduplicator(
				{
					NODE_ENV: 'production',
				},
				async () => library,
			),
		).rejects.toThrow(/IDEMPOTENCY_TABLE_NAME is not set/)
	})

	it('names the missing library', async () => {
		await expect(
			resolveDeduplicator(
				{
					VITEST: 'true',
				},
				async () => {
					throw new Error('Cannot find package')
				},
			),
		).rejects.toThrow(/through @turystack\/nestjs-idempotency/)
	})

	it('runs a key once in skip mode, never waiting on one in flight, and says whether it ran', async () => {
		const { library, runs } = fakeLibrary()
		const deduplicator = await resolveDeduplicator(
			{
				VITEST: 'true',
			},
			async () => library,
		)
		const operation = vi.fn(async () => undefined)

		expect(await deduplicator.run('k', operation, 60_000)).toBe(true)
		expect(await deduplicator.run('k', operation, 60_000)).toBe(false)
		expect(operation).toHaveBeenCalledTimes(1)
		expect(runs[0]).toEqual([
			{
				adapter: 'memory',
			},
			{
				prefix: 'workers',
				timeToLiveSeconds: DEDUPLICATION_TIME_TO_LIVE_SECONDS,
			},
		])
		expect(runs[1]).toEqual([
			'k',
			{
				lockTimeToLiveMilliseconds: 60_000,
				mode: 'skip',
				timeToLiveSeconds: DEDUPLICATION_TIME_TO_LIVE_SECONDS,
				waitTimeout: 0,
			},
		])
		expect(deduplicator).not.toHaveProperty('digest')
	})
})

describe('the idempotency table the stack creates', () => {
	it('has the key and the TTL attribute the dynamodb adapter writes', async () => {
		const library = await import('@turystack/nestjs-idempotency')

		expect(IDEMPOTENCY_TABLE_PARTITION_KEY).toBe(library.IDEMPOTENCY_TABLE_KEY)
		expect(IDEMPOTENCY_TABLE_TTL_ATTRIBUTE).toBe(
			library.IDEMPOTENCY_TTL_ATTRIBUTE,
		)
	})
})
