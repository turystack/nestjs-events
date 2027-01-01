import { randomUUID } from 'node:crypto'

import { functionNameOf } from '@/infra/infra.env.js'
import { invokeFunction } from '@/testing/testing.lambda.js'
import type {
	BatchItemFailure,
	HandlerDeclaration,
	HandlerDeclarations,
	HandlerInvocation,
	HandlerInvoker,
	HandlerInvokerOptions,
	InvocationOptions,
	LambdaFunction,
	ScheduleScope,
} from '@/testing/testing.types.js'
import {
	publishedEventOf,
	queuedEventOf,
	s3EventOf,
	scheduledEventOf,
} from '@/workers/aws/aws.envelope.js'
import type { S3Object } from '@/workers/aws/aws.types.js'
import { canonicalSource } from '@/workers/workers.source.js'

/** EventBridge `source` of an event the invoker sends in a publisher's place. */
export const INVOKER_EVENT_SOURCE = 'nestjs-events.testing'

/** The production stage: no handler is invoked there with an event no source sent. */
const PRODUCTION_STAGE = 'prd'

/**
 * An invocation the invoker refused to send to `prd`. It hands a deployed
 * handler an event no real source sent — a schedule over the scope asked,
 * an order that was never created — in front of real customers, so it is
 * proved in `stg`, as the API client keeps the production smoke to reads.
 */
export class ProductionInvocationRefusal extends Error {
	constructor(functionName: string) {
		super(
			`${functionName} refused in prd: the invoker hands a deployed handler an event no real source sent, and production holds real customers. Invoke it on stg, and skip this case in production (it.runIf(outsideProduction())).`,
		)
		this.name = 'ProductionInvocationRefusal'
	}
}

/** A `@Handler` class name — the last part of the function name. */
const CLASS_NAME = /^[A-Za-z_$][\w$]*$/

/** The sources the invoker builds an event for; a stream batch it does not. */
const INVOKABLE_SOURCES: ReadonlySet<string> = new Set<
	Lowercase<HandlerDeclaration['source']>
>([
	'eventbridge',
	'eventbridge-sqs',
	's3',
	'schedule',
])

/** The `ScheduleScope` keys. */
const SCOPE_KEYS = [
	'organization_ids',
	'user_ids',
] as const

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (!value || typeof value !== 'object') {
		return false
	}
	const isArray = Array.isArray(value)
	return !isArray
}

/** Refuses a schedule invocation that would sweep the whole base. */
function checkedScope(id: string, scope: ScheduleScope | undefined) {
	if (!isPlainObject(scope)) {
		throw new Error(
			`${id} is a schedule: pass scope { organization_ids?, user_ids? } — without it the schedule sweeps every row, as its real run does`,
		)
	}
	const unknownKeys = Object.keys(scope).filter(
		(key) => !SCOPE_KEYS.includes(key as (typeof SCOPE_KEYS)[number]),
	)
	if (unknownKeys.length > 0) {
		throw new Error(
			`${id}: scope takes organization_ids and user_ids, not ${unknownKeys.join(', ')}`,
		)
	}
	let ids = 0
	for (const key of SCOPE_KEYS) {
		const value = scope[key]
		if (value === undefined) {
			continue
		}
		const isIdList =
			Array.isArray(value) &&
			value.every((item) => typeof item === 'string' && item.length > 0)
		if (!isIdList) {
			throw new Error(`${id}: scope.${key} must be a list of ids`)
		}
		ids += value.length
	}
	if (ids === 0) {
		throw new Error(
			`${id}: scope names no id — an empty scope would sweep every row`,
		)
	}
	return scope
}

function checkedFile(id: string, payload: unknown): S3Object {
	const isFile =
		isPlainObject(payload) &&
		typeof payload.bucket === 'string' &&
		typeof payload.key === 'string'
	if (!isFile) {
		throw new Error(
			`${id} is an s3 handler: payload is the S3Object { bucket, key, size?, eTag? }`,
		)
	}
	return payload as S3Object
}

/**
 * The event the handler's real source would deliver, from the same builders
 * the generated stack and the AWS adapter use.
 */
export function eventFor(
	id: string,
	declaration: HandlerDeclaration,
	options: InvocationOptions,
): unknown {
	// a deprecated uppercase source is sent what its lowercase twin is
	const source = canonicalSource(declaration.source)
	const isInvokable = INVOKABLE_SOURCES.has(source)
	if (!isInvokable) {
		throw new Error(
			`${id}: a ${declaration.source} handler is not invokable — the invoker sends ${[
				...INVOKABLE_SOURCES,
			].join(', ')}`,
		)
	}

	const base = {
		id: randomUUID(),
		// No real source sent it: the handler runs as a test, so it writes test
		// rows and no real one.
		test:
			options.run_id === undefined
				? {}
				: {
						run_id: options.run_id,
					},
		time: new Date().toISOString(),
	}

	if (source !== 'schedule' && options.scope !== undefined) {
		throw new Error(
			`${id}: scope applies to a schedule handler only, and ${declaration.handler} is ${source}`,
		)
	}

	if (source === 'schedule') {
		const scope = checkedScope(id, options.scope)
		const payload = options.payload ?? {}
		if (!isPlainObject(payload)) {
			throw new Error(
				`${id} is a schedule: its payload is an object, which receives scope`,
			)
		}
		return scheduledEventOf({
			...base,
			payload: {
				...payload,
				scope,
			},
		})
	}

	if (source === 's3') {
		return queuedEventOf({
			event: s3EventOf({
				file: checkedFile(id, options.payload),
				id: base.id,
				time: base.time,
			}),
			messageId: randomUUID(),
		})
	}

	const published = publishedEventOf({
		...base,
		data: options.payload,
		// only the eventbridge sources are left, and they name their event
		event: (
			declaration as Extract<
				HandlerDeclaration,
				{
					event: string
				}
			>
		).event,
		source: INVOKER_EVENT_SOURCE,
	})

	if (source === 'eventbridge') {
		return published
	}

	return queuedEventOf({
		event: published,
		messageId: randomUUID(),
	})
}

/** `batchItemFailures` of a response, snake_case. */
function batchItemFailuresOf(result: unknown): BatchItemFailure[] {
	if (!isPlainObject(result)) {
		return []
	}
	const failures = result.batchItemFailures
	const isList = Array.isArray(failures)
	if (!isList) {
		return []
	}
	return failures.map((failure) => ({
		item_identifier: String(
			(
				failure as {
					itemIdentifier?: unknown
				}
			).itemIdentifier,
		),
	}))
}

/** The response as Lambda would return it: through JSON, `null` as nothing. */
function throughJson(value: unknown): unknown {
	if (value === undefined) {
		return undefined
	}
	const parsed: unknown = JSON.parse(JSON.stringify(value))
	return parsed === null ? undefined : parsed
}

function answered(input: {
	error?: HandlerInvocation['error']
	functionName: string
	result?: unknown
	startedAt: number
}): HandlerInvocation {
	const batchItemFailures = batchItemFailuresOf(input.result)
	const failed = input.error !== undefined || batchItemFailures.length > 0
	return {
		batch_item_failures: batchItemFailures,
		duration_milliseconds: Math.round(performance.now() - input.startedAt),
		...(input.error && {
			error: input.error,
		}),
		function_name: input.functionName,
		...(input.result !== undefined && {
			result: input.result,
		}),
		status: failed ? 'failed' : 'succeeded',
	}
}

/** The context Lambda passes beside the event, for an in-process call. */
function localContextOf(functionName: string) {
	// Lambda's longest timeout, 15 minutes
	const deadline = Date.now() + 900_000
	return {
		awsRequestId: randomUUID(),
		callbackWaitsForEmptyEventLoop: true,
		functionName,
		functionVersion: '$LATEST',
		getRemainingTimeInMillis: () => Math.max(0, deadline - Date.now()),
		invokedFunctionArn: `arn:aws:lambda:local:000000000000:function:${functionName}`,
		logGroupName: `/aws/lambda/${functionName}`,
		logStreamName: 'local',
		memoryLimitInMB: '1024',
	}
}

async function invokeLocally(
	lambdaFunction: LambdaFunction,
	functionName: string,
	event: unknown,
): Promise<HandlerInvocation> {
	const startedAt = performance.now()
	try {
		const response = await lambdaFunction(event, localContextOf(functionName))
		return answered({
			functionName,
			result: throughJson(response),
			startedAt,
		})
	} catch (error) {
		const thrown = error instanceof Error ? error : new Error(String(error))
		return answered({
			error: {
				message: thrown.message,
				type: thrown.name,
			},
			functionName,
			startedAt,
		})
	}
}

/** The function's JSON answer; Lambda sends `null` for a function that returned nothing. */
function parsedPayload(payload: Uint8Array | undefined): unknown {
	if (!payload || payload.length === 0) {
		return undefined
	}
	const parsed: unknown = JSON.parse(new TextDecoder().decode(payload))
	return parsed === null ? undefined : parsed
}

async function invokeOnStage(
	options: Extract<
		HandlerInvokerOptions,
		{
			target: 'stage'
		}
	>,
	functionName: string,
	event: unknown,
): Promise<HandlerInvocation> {
	const startedAt = performance.now()
	const output = await invokeFunction(
		{
			event,
			functionName,
		},
		options,
	)

	if (output.StatusCode !== 200) {
		throw new Error(
			`lambda:Invoke of ${functionName} answered status ${output.StatusCode}, not 200`,
		)
	}

	const payload = parsedPayload(output.Payload)

	if (output.FunctionError) {
		const { errorMessage, errorType } = (
			isPlainObject(payload) ? payload : {}
		) as {
			errorMessage?: unknown
			errorType?: unknown
		}
		return answered({
			error: {
				message:
					typeof errorMessage === 'string'
						? errorMessage
						: output.FunctionError,
				type: typeof errorType === 'string' ? errorType : output.FunctionError,
			},
			functionName,
			startedAt,
		})
	}

	return answered({
		functionName,
		result: payload,
		startedAt,
	})
}

/** The function a declaration names on the target, refused when it cannot exist. */
function functionNameFor(
	id: string,
	declaration: HandlerDeclaration,
	options: HandlerInvokerOptions,
): string {
	const isClassName = CLASS_NAME.test(declaration.handler)
	if (!isClassName) {
		throw new Error(
			`${id}: handler '${declaration.handler}' is not a @Handler class name — the function is named after the class`,
		)
	}
	if (options.target === 'local') {
		return declaration.handler
	}
	try {
		return functionNameOf(
			options.project,
			options.stage,
			declaration.domain,
			declaration.handler,
			declaration.source.toLowerCase(),
		)
	} catch (error) {
		throw new Error(`${id}: ${(error as Error).message}`)
	}
}

/**
 * The handler invoker of an E2E suite. One call shape on both targets: on
 * `local` the handler's function runs in this process, on `stage` the
 * deployed function `<stage>-<project>-<domain>-<handler>-fn` is invoked with
 * `lambda:Invoke`. Either way it receives the event its real source sends
 * and the call returns when the handler returns. On `prd` every invocation
 * is refused before it leaves (`ProductionInvocationRefusal`).
 *
 * @example
 * ```ts
 * const handlers = createHandlerInvoker({
 *   handlers: { 'user.send-birthday': { domain: 'usr', handler: 'SendBirthdayHandler', source: 'schedule' } },
 *   project: 'acme',
 *   stage: 'stg',
 *   target: 'stage',
 * })
 * const invocation = await handlers.invoke('user.send-birthday', { scope: { user_ids: [user.id] } })
 * expect(invocation.status).toBe('succeeded')
 * ```
 */
export function createHandlerInvoker<
	const Declarations extends HandlerDeclarations,
>(options: HandlerInvokerOptions<Declarations>): HandlerInvoker<Declarations> {
	return {
		async invoke(id, invocationOptions = {}) {
			const hasDeclaration = Object.hasOwn(options.handlers, id)
			if (!hasDeclaration) {
				const declared = Object.keys(options.handlers).sort().join(', ')
				throw new Error(
					`No handler declared as '${id}' — declared: ${declared || 'none'}`,
				)
			}
			const declaration = options.handlers[id]
			const functionName = functionNameFor(id, declaration, options)
			const event = eventFor(id, declaration, invocationOptions)

			if (options.target === 'stage') {
				if (options.stage === PRODUCTION_STAGE) {
					throw new ProductionInvocationRefusal(functionName)
				}
				return invokeOnStage(options, functionName, event)
			}

			const lambdaFunction = Object.hasOwn(
				options.functions,
				declaration.handler,
			)
				? options.functions[declaration.handler]
				: undefined
			if (typeof lambdaFunction !== 'function') {
				throw new Error(
					`${id}: no local function for ${declaration.handler} — pass the handler its entry exports in functions`,
				)
			}
			return invokeLocally(lambdaFunction, functionName, event)
		},
	}
}
