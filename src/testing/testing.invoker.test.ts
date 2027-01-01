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

import { defineEvent } from '@/contract/event.js'
import {
	createHandlerInvoker,
	eventFor,
	INVOKER_EVENT_SOURCE,
	ProductionInvocationRefusal,
} from '@/testing/testing.invoker.js'
import type {
	LambdaClientLike,
	LambdaFunction,
	LambdaInvokeInput,
	LambdaInvokeOutput,
} from '@/testing/testing.types.js'
import type { S3Object } from '@/workers/aws/aws.types.js'
import {
	Handler,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { WorkersModule } from '@/workers/workers.module.js'

/** The SDK is replaced: nothing in these tests may reach AWS. */
vi.mock('@aws-sdk/client-lambda', () => {
	throw new Error('Cannot find package')
})

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {
		send = vi.fn(async () => ({
			Entries: [],
			FailedEntryCount: 0,
		}))
	},
	PutEventsCommand: class {},
}))

// WorkersModule boots the publisher, which needs the bus name the stack injects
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

beforeEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})
afterEach(() => {
	handlerRegistry.clear()
	handlerMetadataRegistry.clear()
})

const OrderCreated = defineEvent(
	'order.created',
	z.object({
		created_at: z.date(),
		order_id: z.string(),
	}),
)

const DAILY = {
	trigger: {
		schedule: 'rate(1 day)',
	},
} as const

const UPLOADS = {
	trigger: {
		path: 'uploads/',
	},
}

/** The workers app of one handler, as `*.handler.ts` builds it. */
function workersOf(HandlerClass: new (...args: never[]) => unknown) {
	@Module({
		imports: [
			WorkersModule.register({
				adapter: 'aws',
				project: 'acme',
			}),
		],
		providers: [
			HandlerClass,
		],
	})
	class WorkersAppModule {}

	return Serverless.create(WorkersAppModule) as LambdaFunction
}

/**
 * A deployed function stood in for by the real one: the invoke's bytes are
 * parsed back into the event, the function runs, and its answer goes back as
 * Lambda sends it — JSON bytes, `FunctionError` when it threw.
 */
function lambdaOf(lambdaFunction: LambdaFunction) {
	const inputs: LambdaInvokeInput[] = []
	const client: LambdaClientLike = {
		async send(command) {
			inputs.push(command.input)
			const event = JSON.parse(new TextDecoder().decode(command.input.Payload))
			try {
				const response = await lambdaFunction(event, {})
				return {
					Payload: new TextEncoder().encode(JSON.stringify(response ?? null)),
					StatusCode: 200,
				}
			} catch (error) {
				return {
					FunctionError: 'Unhandled',
					Payload: new TextEncoder().encode(
						JSON.stringify({
							errorMessage: (error as Error).message,
							errorType: (error as Error).name,
						}),
					),
					StatusCode: 200,
				}
			}
		},
	}
	return {
		client,
		inputs,
	}
}

/** A client that answers one fixed output. */
function answering(output: LambdaInvokeOutput) {
	const send = vi.fn(async (_command: { input: LambdaInvokeInput }) => output)
	return {
		client: {
			send,
		} satisfies LambdaClientLike,
		send,
	}
}

function bytesOf(value: unknown) {
	return new TextEncoder().encode(JSON.stringify(value))
}

describe('createHandlerInvoker — local target, through Serverless.create', () => {
	it('delivers an eventbridge-sqs event through the real envelope: a Date arrives as a Date', async () => {
		const execute = vi.fn(async (_payload: unknown) => {})

		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class ReserveStockHandler {
			execute = execute
		}

		const handlers = createHandlerInvoker({
			functions: {
				ReserveStockHandler: workersOf(ReserveStockHandler),
			},
			handlers: {
				'order.reserve-stock': {
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source: 'eventbridge-sqs',
				},
			},
			target: 'local',
		})
		const createdAt = new Date('2026-11-23T10:00:00.000Z')

		const invocation = await handlers.invoke('order.reserve-stock', {
			payload: {
				created_at: createdAt,
				order_id: 'order-1',
			},
		})

		expect(invocation).toEqual({
			batch_item_failures: [],
			duration_milliseconds: expect.any(Number),
			function_name: 'ReserveStockHandler',
			status: 'succeeded',
		})
		expect(execute).toHaveBeenCalledWith(
			{
				created_at: createdAt,
				order_id: 'order-1',
			},
			expect.any(Object),
		)
	})

	it('reports the record a queue handler failed as a batch item failure', async () => {
		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class ReserveStockHandler {
			async execute() {
				throw new Error('out of stock')
			}
		}

		const handlers = createHandlerInvoker({
			functions: {
				ReserveStockHandler: workersOf(ReserveStockHandler),
			},
			handlers: {
				'order.reserve-stock': {
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source: 'eventbridge-sqs',
				},
			},
			target: 'local',
		})

		const invocation = await handlers.invoke('order.reserve-stock', {
			payload: {
				created_at: new Date(),
				order_id: 'order-1',
			},
		})

		expect(invocation.status).toBe('failed')
		expect(invocation.error).toBeUndefined()
		expect(invocation.batch_item_failures).toEqual([
			{
				item_identifier: expect.any(String),
			},
		])
		expect(invocation.result).toEqual({
			batchItemFailures: [
				{
					itemIdentifier: invocation.batch_item_failures[0].item_identifier,
				},
			],
		})
	})

	it('reports a direct eventbridge handler that throws as the function error', async () => {
		@Handler('eventbridge', {
			event: OrderCreated,
		})
		class NotifyOrderHandler {
			async execute() {
				throw new Error('provider down')
			}
		}

		const handlers = createHandlerInvoker({
			functions: {
				NotifyOrderHandler: workersOf(NotifyOrderHandler),
			},
			handlers: {
				'order.notify': {
					domain: 'ord',
					event: 'order.created',
					handler: 'NotifyOrderHandler',
					source: 'eventbridge',
				},
			},
			target: 'local',
		})

		const invocation = await handlers.invoke('order.notify', {
			payload: {
				created_at: new Date(),
				order_id: 'order-1',
			},
		})

		expect(invocation).toEqual({
			batch_item_failures: [],
			duration_milliseconds: expect.any(Number),
			error: {
				message: '1 of 1 record(s) failed in NotifyOrderHandler',
				type: 'Error',
			},
			function_name: 'NotifyOrderHandler',
			status: 'failed',
		})
	})

	it('delivers a schedule its payload with the scope', async () => {
		const execute = vi.fn(async (_payload: unknown) => {})
		const schema = z.object({
			scope: z
				.object({
					organization_ids: z.array(z.string()).optional(),
					user_ids: z.array(z.string()).optional(),
				})
				.optional(),
			template: z.string(),
		})

		@Handler(
			'schedule',
			{
				schema,
			},
			DAILY,
		)
		class SendBirthdayHandler {
			execute = execute
		}

		const handlers = createHandlerInvoker({
			functions: {
				SendBirthdayHandler: workersOf(SendBirthdayHandler),
			},
			handlers: {
				'user.send-birthday': {
					domain: 'ord',
					handler: 'SendBirthdayHandler',
					source: 'schedule',
				},
			},
			target: 'local',
		})

		const invocation = await handlers.invoke('user.send-birthday', {
			payload: {
				template: 'birthday',
			},
			scope: {
				user_ids: [
					'user-1',
				],
			},
		})

		expect(invocation.status).toBe('succeeded')
		expect(execute).toHaveBeenCalledWith(
			{
				scope: {
					user_ids: [
						'user-1',
					],
				},
				template: 'birthday',
			},
			expect.any(Object),
		)
	})

	it('delivers an S3 handler its file', async () => {
		const execute = vi.fn(async (_file: S3Object) => {})

		@Handler('s3', undefined, UPLOADS)
		class ImportUploadHandler {
			execute = execute
		}

		const handlers = createHandlerInvoker({
			functions: {
				ImportUploadHandler: workersOf(ImportUploadHandler),
			},
			handlers: {
				'upload.import': {
					domain: 'ord',
					handler: 'ImportUploadHandler',
					source: 's3',
				},
			},
			target: 'local',
		})

		const invocation = await handlers.invoke('upload.import', {
			payload: {
				bucket: 'dev-acme-files-abc123',
				key: 'uploads/a.csv',
				size: 12,
			},
		})

		expect(invocation.status).toBe('succeeded')
		expect(execute).toHaveBeenCalledWith(
			{
				bucket: 'dev-acme-files-abc123',
				key: 'uploads/a.csv',
				size: 12,
			},
			expect.any(Object),
		)
	})

	it('passes a Lambda-shaped context, and a thrown non-Error as its text', async () => {
		const lambdaFunction = vi.fn(async () => {
			throw 'broken'
		})
		const handlers = createHandlerInvoker({
			functions: {
				ThrowingHandler: lambdaFunction,
			},
			handlers: {
				'thing.throw': {
					domain: 'ord',
					event: 'thing.happened',
					handler: 'ThrowingHandler',
					source: 'eventbridge',
				},
			},
			target: 'local',
		})

		const invocation = await handlers.invoke('thing.throw')

		expect(invocation.error).toEqual({
			message: 'broken',
			type: 'Error',
		})
		const [, context] = lambdaFunction.mock.calls[0] as unknown as [
			unknown,
			{
				awsRequestId: string
				functionName: string
				getRemainingTimeInMillis: () => number
			},
		]
		expect(context.functionName).toBe('ThrowingHandler')
		expect(context.awsRequestId).toEqual(expect.any(String))
		expect(context.getRemainingTimeInMillis()).toBeGreaterThan(0)
	})

	it('refuses a handler with no local function', async () => {
		const handlers = createHandlerInvoker({
			functions: {},
			handlers: {
				'user.constructor': {
					domain: 'ord',
					handler: 'constructor',
					source: 'schedule',
				},
				'user.send-birthday': {
					domain: 'ord',
					handler: 'SendBirthdayHandler',
					source: 'schedule',
				},
			},
			target: 'local',
		})

		await expect(
			handlers.invoke('user.send-birthday', {
				scope: {
					user_ids: [
						'user-1',
					],
				},
			}),
		).rejects.toThrow('no local function for SendBirthdayHandler')
		// an inherited key is not a function the suite passed
		await expect(
			handlers.invoke('user.constructor', {
				scope: {
					user_ids: [
						'user-1',
					],
				},
			}),
		).rejects.toThrow('no local function for constructor')
	})
})

describe('createHandlerInvoker — stage target', () => {
	it('invokes <stage>-<project>-<domain>-<handler>-fn synchronously with the event the deployed function reads', async () => {
		const execute = vi.fn(async (_payload: unknown) => {})

		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class ReserveStockHandler {
			execute = execute
		}

		const lambda = lambdaOf(workersOf(ReserveStockHandler))
		const handlers = createHandlerInvoker({
			client: lambda.client,
			handlers: {
				'order.reserve-stock': {
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source: 'eventbridge-sqs',
				},
			},
			project: 'acme',
			stage: 'stg',
			target: 'stage',
		})
		const createdAt = new Date('2026-11-23T10:00:00.000Z')

		const invocation = await handlers.invoke('order.reserve-stock', {
			payload: {
				created_at: createdAt,
				order_id: 'order-1',
			},
		})

		expect(invocation).toEqual({
			batch_item_failures: [],
			duration_milliseconds: expect.any(Number),
			function_name: 'stg-acme-ord-reserve-stock-fn',
			status: 'succeeded',
		})
		expect(lambda.inputs).toHaveLength(1)
		expect(lambda.inputs[0].FunctionName).toBe('stg-acme-ord-reserve-stock-fn')
		expect(lambda.inputs[0].InvocationType).toBe('RequestResponse')
		// the Date crossed the JSON bytes of the invoke as a Date
		expect(execute).toHaveBeenCalledWith(
			{
				created_at: createdAt,
				order_id: 'order-1',
			},
			expect.any(Object),
		)
	})

	it('reads the batch item failures of a deployed queue handler', async () => {
		@Handler('eventbridge-sqs', {
			event: OrderCreated,
		})
		class ReserveStockHandler {
			async execute() {
				throw new Error('out of stock')
			}
		}

		const lambda = lambdaOf(workersOf(ReserveStockHandler))
		const handlers = createHandlerInvoker({
			client: lambda.client,
			handlers: {
				'order.reserve-stock': {
					domain: 'ord',
					event: 'order.created',
					handler: 'ReserveStockHandler',
					source: 'eventbridge-sqs',
				},
			},
			project: 'acme',
			stage: 'stg',
			target: 'stage',
		})

		const invocation = await handlers.invoke('order.reserve-stock', {
			payload: {
				created_at: new Date(),
				order_id: 'order-1',
			},
		})

		const sent = JSON.parse(
			new TextDecoder().decode(lambda.inputs[0].Payload),
		) as {
			Records: {
				messageId: string
			}[]
		}
		expect(invocation.status).toBe('failed')
		expect(invocation.batch_item_failures).toEqual([
			{
				item_identifier: sent.Records[0].messageId,
			},
		])
	})

	it('reads a function error from FunctionError and the error payload', async () => {
		const { client } = answering({
			FunctionError: 'Unhandled',
			Payload: bytesOf({
				errorMessage: '1 of 1 record(s) failed in NotifyOrderHandler',
				errorType: 'Error',
			}),
			StatusCode: 200,
		})
		const handlers = createHandlerInvoker({
			client,
			handlers: {
				'order.notify': {
					domain: 'ord',
					event: 'order.created',
					handler: 'NotifyOrderHandler',
					source: 'eventbridge',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		})

		const invocation = await handlers.invoke('order.notify')

		expect(invocation).toEqual({
			batch_item_failures: [],
			duration_milliseconds: expect.any(Number),
			error: {
				message: '1 of 1 record(s) failed in NotifyOrderHandler',
				type: 'Error',
			},
			function_name: 'dev-acme-ord-notify-order-direct-fn',
			status: 'failed',
		})
	})

	it('names the FunctionError when the error payload is not Lambda’s', async () => {
		const { client } = answering({
			FunctionError: 'Unhandled',
			StatusCode: 200,
		})
		const handlers = createHandlerInvoker({
			client,
			handlers: {
				'order.notify': {
					domain: 'ord',
					event: 'order.created',
					handler: 'NotifyOrderHandler',
					source: 'eventbridge',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		})

		const invocation = await handlers.invoke('order.notify')

		expect(invocation.error).toEqual({
			message: 'Unhandled',
			type: 'Unhandled',
		})
	})

	it('returns the response a function answered', async () => {
		const { client } = answering({
			Payload: bytesOf({
				processed: 3,
			}),
			StatusCode: 200,
		})
		const handlers = createHandlerInvoker({
			client,
			handlers: {
				'order.notify': {
					domain: 'ord',
					event: 'order.created',
					handler: 'NotifyOrderHandler',
					source: 'eventbridge',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		})

		const invocation = await handlers.invoke('order.notify')

		expect(invocation.status).toBe('succeeded')
		expect(invocation.result).toEqual({
			processed: 3,
		})
	})

	it('throws when the invoke itself fails or answers another status', async () => {
		const rejecting: LambdaClientLike = {
			send: async () => {
				throw new Error('AccessDeniedException')
			},
		}
		const declarations = {
			'order.notify': {
				domain: 'ord',
				event: 'order.created',
				handler: 'NotifyOrderHandler',
				source: 'eventbridge',
			},
		} as const

		await expect(
			createHandlerInvoker({
				client: rejecting,
				handlers: declarations,
				project: 'acme',
				stage: 'dev',
				target: 'stage',
			}).invoke('order.notify'),
		).rejects.toThrow(
			'lambda:Invoke of dev-acme-ord-notify-order-direct-fn failed: AccessDeniedException',
		)

		await expect(
			createHandlerInvoker({
				client: answering({
					StatusCode: 202,
				}).client,
				handlers: declarations,
				project: 'acme',
				stage: 'dev',
				target: 'stage',
			}).invoke('order.notify'),
		).rejects.toThrow('answered status 202, not 200')
	})

	it('abbreviates a long handler’s function name, as the stack names it', async () => {
		const { client, send } = answering({
			StatusCode: 200,
		})
		const invocation = await createHandlerInvoker({
			client,
			handlers: {
				'thing.long': {
					domain: 'ord',
					handler: `Handler${'x'.repeat(60)}`,
					source: 'schedule',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		}).invoke('thing.long', {
			scope: {
				user_ids: [
					'user-1',
				],
			},
		})

		expect(invocation.function_name).toMatch(
			/^dev-acme-ord-handlerx+-[0-9a-f]{4}-fn$/,
		)
		expect(invocation.function_name).toHaveLength(64)
		expect(send).toHaveBeenCalledTimes(1)
	})

	it('refuses, before invoking, a function name no stack can deploy', async () => {
		const { client, send } = answering({
			StatusCode: 200,
		})
		const handlers = createHandlerInvoker({
			client,
			handlers: {
				'thing.long': {
					domain: 'ord',
					handler: `Handler${'x'.repeat(60)}`,
					source: 'schedule',
				},
				'thing.path': {
					domain: 'ord',
					handler: 'orders/NotifyOrderHandler',
					source: 'schedule',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		})
		const scope = {
			user_ids: [
				'user-1',
			],
		}
		// an id the suite did not declare does not compile
		expectTypeOf(handlers.invoke)
			.parameter(0)
			.toEqualTypeOf<'thing.long' | 'thing.path'>()

		await expect(
			createHandlerInvoker({
				client,
				handlers: {
					'thing.long': {
						domain: 'ord',
						handler: 'NotifyOrderHandler',
						source: 'schedule',
					},
				},
				project: 'acme',
				stage: 'joao-x',
				target: 'stage',
			}).invoke('thing.long', {
				scope,
			}),
		).rejects.toThrow('thing.long: Stage "joao-x" must be at most 12')
		await expect(
			handlers.invoke('thing.path', {
				scope,
			}),
		).rejects.toThrow('is not a @Handler class name')
		await expect(
			handlers.invoke('thing.missing' as 'thing.long', {
				scope,
			}),
		).rejects.toThrow(
			"No handler declared as 'thing.missing' — declared: thing.long, thing.path",
		)
		await expect(
			createHandlerInvoker({
				client,
				handlers: {
					'order.notify': {
						domain: 'orders',
						event: 'order.created',
						handler: 'NotifyOrderHandler',
						source: 'eventbridge',
					},
				},
				project: 'acme',
				stage: 'dev',
				target: 'stage',
			}).invoke('order.notify'),
		).rejects.toThrow(
			'order.notify: Domain code "orders" must be three lowercase letters',
		)
		expect(send).not.toHaveBeenCalled()
	})

	it('refuses every invocation on prd before it leaves, and lets the same declaration through on stg', async () => {
		const { client, send } = answering({
			StatusCode: 200,
		})
		const declarations = {
			'order.notify': {
				domain: 'ord',
				event: 'order.created',
				handler: 'NotifyOrderHandler',
				source: 'eventbridge',
			},
			'user.send-birthday': {
				domain: 'ord',
				handler: 'SendBirthdayHandler',
				source: 'schedule',
			},
		} as const
		const production = createHandlerInvoker({
			client,
			handlers: declarations,
			project: 'acme',
			stage: 'prd',
			target: 'stage',
		})

		await expect(
			production.invoke('order.notify', {
				payload: {
					order_id: 'order-1',
				},
			}),
		).rejects.toThrow(ProductionInvocationRefusal)
		await expect(
			production.invoke('user.send-birthday', {
				scope: {
					user_ids: [
						'user-1',
					],
				},
			}),
		).rejects.toThrow(
			'prd-acme-ord-send-birthday-fn refused in prd: the invoker hands a deployed handler an event no real source sent',
		)
		expect(send).not.toHaveBeenCalled()

		await expect(
			createHandlerInvoker({
				client,
				handlers: declarations,
				project: 'acme',
				stage: 'stg',
				target: 'stage',
			}).invoke('order.notify'),
		).resolves.toMatchObject({
			function_name: 'stg-acme-ord-notify-order-direct-fn',
			status: 'succeeded',
		})
		expect(send).toHaveBeenCalledTimes(1)
	})

	it('asks for @aws-sdk/client-lambda when no client is given and it is not installed', async () => {
		const handlers = createHandlerInvoker({
			handlers: {
				'order.notify': {
					domain: 'ord',
					event: 'order.created',
					handler: 'NotifyOrderHandler',
					source: 'eventbridge',
				},
			},
			project: 'acme',
			stage: 'dev',
			target: 'stage',
		})

		await expect(handlers.invoke('order.notify')).rejects.toThrow(
			'@aws-sdk/client-lambda is not installed',
		)
	})
})

describe('schedule scope', () => {
	const { client, send } = answering({
		Payload: bytesOf(null),
		StatusCode: 200,
	})
	const handlers = createHandlerInvoker({
		client,
		handlers: {
			'order.notify': {
				domain: 'ord',
				event: 'order.created',
				handler: 'NotifyOrderHandler',
				source: 'eventbridge',
			},
			'user.send-birthday': {
				domain: 'ord',
				handler: 'SendBirthdayHandler',
				source: 'schedule',
			},
		},
		project: 'acme',
		stage: 'stg',
		target: 'stage',
	})

	beforeEach(() => {
		send.mockClear()
	})

	it.each([
		{
			expected: 'pass scope',
			options: {},
			what: 'no scope',
		},
		{
			expected: 'scope names no id',
			options: {
				scope: {},
			},
			what: 'an empty scope',
		},
		{
			expected: 'scope names no id',
			options: {
				scope: {
					organization_ids: [],
					user_ids: [],
				},
			},
			what: 'empty id lists',
		},
		{
			expected: 'not tenant_ids',
			options: {
				scope: {
					tenant_ids: [
						'x',
					],
				},
			},
			what: 'an unknown key',
		},
		{
			expected: 'scope.user_ids must be a list of ids',
			options: {
				scope: {
					user_ids: 'user-1',
				},
			},
			what: 'ids that are not a list',
		},
		{
			expected: 'its payload is an object',
			options: {
				payload: [
					'x',
				],
				scope: {
					user_ids: [
						'user-1',
					],
				},
			},
			what: 'a payload that is not an object',
		},
	])(
		'refuses a schedule invoked with $what, before invoking',
		async ({ expected, options }) => {
			await expect(
				handlers.invoke('user.send-birthday', options as never),
			).rejects.toThrow(expected)
			expect(send).not.toHaveBeenCalled()
		},
	)

	it('refuses a scope on a handler that is not a schedule', async () => {
		await expect(
			handlers.invoke('order.notify', {
				scope: {
					user_ids: [
						'user-1',
					],
				},
			}),
		).rejects.toThrow('scope applies to a schedule handler only')
		expect(send).not.toHaveBeenCalled()
	})

	it('sends the generated schedule’s event with the scope in the payload', async () => {
		const invocation = await handlers.invoke('user.send-birthday', {
			payload: {
				template: 'birthday',
			},
			scope: {
				organization_ids: [
					'organization-1',
				],
			},
		})

		expect(invocation.status).toBe('succeeded')
		expect(invocation.result).toBeUndefined()
		const [command] = send.mock.calls[0]
		expect(JSON.parse(new TextDecoder().decode(command.input.Payload))).toEqual(
			{
				detail: {
					json: {
						data: {
							scope: {
								organization_ids: [
									'organization-1',
								],
							},
							template: 'birthday',
						},
						turystack: {
							test: {},
							version: 2,
						},
					},
				},
				'detail-type': 'Scheduled Event',
				id: expect.any(String),
				source: 'aws.scheduler',
				time: expect.any(String),
			},
		)
	})
})

describe('eventFor', () => {
	it('sends a direct eventbridge handler the bus event, its detail the publisher’s envelope', () => {
		const event = eventFor(
			'order.notify',
			{
				domain: 'ord',
				event: 'order.created',
				handler: 'NotifyOrderHandler',
				source: 'eventbridge',
			},
			{
				payload: {
					order_id: 'order-1',
				},
			},
		)

		expect(event).toEqual({
			detail: {
				json: {
					data: {
						order_id: 'order-1',
					},
					turystack: {
						published_at: expect.any(String),
						test: {},
						version: 2,
					},
				},
			},
			'detail-type': 'order.created',
			id: expect.any(String),
			source: INVOKER_EVENT_SOURCE,
			time: expect.any(String),
		})
	})

	it('refuses a source it builds no event for', () => {
		expect(() =>
			eventFor(
				'order.stream',
				{
					domain: 'ord',
					handler: 'OrderStreamHandler',
					source: 'dynamodb-stream',
				} as never,
				{},
			),
		).toThrow('a dynamodb-stream handler is not invokable')
	})

	it('refuses an S3 payload that is not a file', () => {
		expect(() =>
			eventFor(
				'upload.import',
				{
					domain: 'ord',
					handler: 'ImportUploadHandler',
					source: 's3',
				},
				{
					payload: {
						key: 'uploads/a.csv',
					},
				},
			),
		).toThrow('payload is the S3Object { bucket, key, size?, eTag? }')
	})
})
