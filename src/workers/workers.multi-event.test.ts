import { Module } from '@nestjs/common'
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	expectTypeOf,
	it,
	vi,
} from 'vitest'
import { z } from 'zod'

import { encodePayload } from '@/contract/envelope.js'
import { defineEvent } from '@/contract/event.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'
import type { ReceivedEvent } from '@/workers/workers.types.js'

// WorkersModule boots the publisher, which needs the bus name the stack
// injects; no handler here publishes, so nothing reaches it
let busName: string | undefined
beforeAll(() => {
	busName = process.env.EVENT_BUS_NAME
	process.env.EVENT_BUS_NAME = 'dev-acme-bus'
})
afterAll(() => {
	if (busName === undefined) {
		delete process.env.EVENT_BUS_NAME
	} else {
		process.env.EVENT_BUS_NAME = busName
	}
})

const UserSignedUp = defineEvent(
	'iam.user_signed_up',
	z.object({
		email: z.string(),
		identifier: z.string(),
	}),
)

/** A transform: parsing twice would hand the second parse a number. */
const CodeRequested = defineEvent(
	'iam.code_requested',
	z.object({
		code: z.string().transform(Number),
		identifier: z.string(),
	}),
)

const MemberInvited = defineEvent(
	'iam.member_invited',
	z.object({
		identifier: z.string(),
		link: z.string().url(),
	}),
)

/** An SQS record as the one rule delivers it: the bus envelope, published by the API. */
function record(name: string, data: unknown, messageId = 'msg-1') {
	return {
		body: JSON.stringify({
			detail: JSON.parse(encodePayload(data)),
			'detail-type': name,
			id: `eb-${messageId}`,
			source: 'acme',
		}),
		eventSource: 'aws:sqs',
		messageId,
	}
}

function lambdaOf(handlerClass: new (...args: never[]) => unknown) {
	@Module({
		imports: [
			WorkersModule.register({
				project: 'acme',
			}),
		],
		providers: [
			handlerClass,
		],
	})
	class AppModule {}

	return Serverless.create(AppModule)
}

describe("@Handler('eventbridge-sqs', { events })", () => {
	beforeEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	afterEach(() => {
		handlerRegistry.clear()
		handlerMetadataRegistry.clear()
	})

	it('records every event name and schema, for one rule listing every detail-type', () => {
		@Handler('eventbridge-sqs', {
			events: [
				UserSignedUp,
				CodeRequested,
			],
		})
		class SendEmailHandler {
			async execute() {}
		}

		const metadata = handlerMetadataRegistry.get(SendEmailHandler as never)

		expect(metadata?.events).toEqual([
			'iam.user_signed_up',
			'iam.code_requested',
		])
		expect(metadata?.event).toBeUndefined()
		expect(metadata?.schema).toBeUndefined()
		expect(
			[
				...(metadata?.eventSchemas?.keys() ?? []),
			].sort(),
		).toEqual([
			'iam.code_requested',
			'iam.user_signed_up',
		])
	})

	it('hands the handler { name, data }, data parsed once by its event schema', async () => {
		const received: unknown[] = []

		@Handler('eventbridge-sqs', {
			events: [
				UserSignedUp,
				CodeRequested,
				MemberInvited,
			],
		})
		class SendEmailHandler {
			async execute(
				event: ReceivedEvent<
					typeof UserSignedUp | typeof CodeRequested | typeof MemberInvited
				>,
			) {
				received.push(event)
			}
		}

		const result = await lambdaOf(SendEmailHandler)(
			{
				Records: [
					record(
						'iam.code_requested',
						{
							code: '123456',
							identifier: 'c-1',
						},
						'msg-1',
					),
					record(
						'iam.user_signed_up',
						{
							email: 'a@acme.com',
							identifier: 'u-1',
						},
						'msg-2',
					),
				],
			},
			{},
		)

		expect(result).toBeUndefined()
		expect(received).toEqual([
			{
				// the schema's transformed 123456, parsed once
				data: {
					code: 123456,
					identifier: 'c-1',
				},
				name: 'iam.code_requested',
			},
			{
				data: {
					email: 'a@acme.com',
					identifier: 'u-1',
				},
				name: 'iam.user_signed_up',
			},
		])
	})

	it('fails a record whose payload breaks its event’s schema, or whose event it does not take', async () => {
		const execute = vi.fn(async () => undefined)

		@Handler('eventbridge-sqs', {
			events: [
				UserSignedUp,
				MemberInvited,
			],
		})
		class SendEmailHandler {
			execute = execute
		}

		const result = await lambdaOf(SendEmailHandler)(
			{
				Records: [
					record(
						'iam.member_invited',
						{
							identifier: 'i-1',
							link: 'not a url',
						},
						'bad-payload',
					),
					record(
						'iam.code_requested',
						{
							code: '1',
							identifier: 'c-1',
						},
						'unknown-event',
					),
					record(
						'iam.user_signed_up',
						{
							email: 'a@acme.com',
							identifier: 'u-1',
						},
						'good',
					),
				],
			},
			{},
		)

		expect(result).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: 'bad-payload',
				},
				{
					itemIdentifier: 'unknown-event',
				},
			],
		})
		expect(execute).toHaveBeenCalledTimes(1)
		expect(execute).toHaveBeenCalledWith(
			{
				data: {
					email: 'a@acme.com',
					identifier: 'u-1',
				},
				name: 'iam.user_signed_up',
			},
			expect.any(Object),
		)
	})

	it('types execute as the union of { name, data } per event, data the schema output', () => {
		type Received = ReceivedEvent<typeof UserSignedUp | typeof CodeRequested>

		expectTypeOf<Received>().toEqualTypeOf<
			| {
					data: {
						email: string
						identifier: string
					}
					name: 'iam.user_signed_up'
			  }
			| {
					data: {
						code: number
						identifier: string
					}
					name: 'iam.code_requested'
			  }
		>()
	})

	it('keeps { event } as it was: the parsed payload, no envelope', async () => {
		const received: unknown[] = []

		@Handler('eventbridge-sqs', {
			event: CodeRequested,
		})
		class OneEventHandler {
			async execute(event: unknown) {
				received.push(event)
			}
		}

		await lambdaOf(OneEventHandler)(
			{
				Records: [
					record('iam.code_requested', {
						code: '7',
						identifier: 'c-1',
					}),
				],
			},
			{},
		)

		expect(received).toEqual([
			{
				code: 7,
				identifier: 'c-1',
			},
		])
	})

	it.each([
		[
			'an empty list',
			{
				events: [],
			},
			'needs { events } to list at least one event',
		],
		[
			'a name twice',
			{
				events: [
					UserSignedUp,
					defineEvent('iam.user_signed_up', z.object({})),
				],
			},
			"lists 'iam.user_signed_up' twice",
		],
		[
			'something that is no event',
			{
				events: [
					{
						name: 'x',
					},
				],
			},
			'is not an event from defineEvent',
		],
		[
			'both { event } and { events }',
			{
				event: UserSignedUp,
				events: [
					MemberInvited,
				],
			},
			'takes { event } or { events }, not both',
		],
	])('refuses %s', (_case, options, message) => {
		expect(() =>
			(Handler as (...args: unknown[]) => unknown)('eventbridge-sqs', options),
		).toThrow(message)
	})

	it('refuses { events } on a source that consumes no published event', () => {
		expect(() =>
			(Handler as (...args: unknown[]) => unknown)(
				'schedule',
				{
					events: [
						UserSignedUp,
					],
				},
				{
					trigger: {
						schedule: 'rate(1 hour)',
					},
				},
			),
		).toThrow("@Handler('schedule') takes no { events }")
	})
})
