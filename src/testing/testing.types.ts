import type { S3Object } from '@/workers/aws/aws.types.js'

/**
 * The 3-letter code of a handler's domain (`'bil'`), which names its
 * function with the class name: `<stage>-<project>-<domain>-<handler>-fn`.
 * A domain's is the one the root `package.json` declares
 * (`turystack.domainCodes`); a library consumer's is fixed — `'ntf'` for
 * `notifications/`, `'trl'` for `database-translation/`.
 */
type HandlerDomain = {
	domain: string
}

/**
 * What the invoker knows of one handler: its domain's code and its
 * `@Handler` class name, which name the function, and its source, which
 * picks the event it is sent. The uppercase sources (`'EVENTBRIDGE-SQS'`, …)
 * are deprecated spellings of the lowercase ones, still accepted.
 */
export type HandlerDeclaration = HandlerDomain &
	(
		| {
				/** Name of the one event the handler consumes — the event's `detail-type`. */
				event: string
				/** The `@Handler` class name. */
				handler: string
				source:
					| 'eventbridge'
					| 'eventbridge-sqs'
					/** @deprecated Write `'eventbridge'`. */
					| 'EVENTBRIDGE'
					/** @deprecated Write `'eventbridge-sqs'`. */
					| 'EVENTBRIDGE-SQS'
		  }
		| {
				/** The `@Handler` class name. */
				handler: string
				/** `'S3'` is deprecated: write `'s3'`. */
				source: 's3' | 'S3'
		  }
		| {
				/** The `@Handler` class name. */
				handler: string
				/** `'SCHEDULE'` is deprecated: write `'schedule'`. */
				source: 'schedule' | 'SCHEDULE'
		  }
	)

/** The handlers a suite invokes, by the id the suite calls them by. */
export type HandlerDeclarations = Record<string, HandlerDeclaration>

/**
 * The rows a schedule may touch in one invocation. Required for a
 * `schedule`: without it a schedule sweeps the whole base, as the real run
 * does. It reaches the handler as the payload's `scope` field.
 */
export type ScheduleScope = {
	organization_ids?: string[]
	user_ids?: string[]
}

/** The second argument of `invoke`. */
export type InvocationOptions = {
	/**
	 * What the handler receives: the event's data for `eventbridge*`, the
	 * `S3Object` for `s3`, the schedule's payload (an object) for `schedule`.
	 */
	payload?: unknown
	/** The test run the invocation belongs to: what the handler writes is the run's. */
	run_id?: string
	/** Required for a `schedule`, refused for every other source. */
	scope?: ScheduleScope
}

/** What `Serverless.create(Module)` returns, the function a workers entry exports. */
export type LambdaFunction = (
	event: unknown,
	context: unknown,
) => Promise<unknown>

/** `lambda:Invoke` input, as `@aws-sdk/client-lambda` names it. */
export type LambdaInvokeInput = {
	FunctionName: string
	InvocationType: 'RequestResponse'
	Payload: Uint8Array
}

/** The part of `lambda:Invoke`'s output the invoker reads. */
export type LambdaInvokeOutput = {
	/** Set when the function threw: `Unhandled`. */
	FunctionError?: string
	/** The function's response, or its error, as JSON bytes. */
	Payload?: Uint8Array
	StatusCode?: number
}

/**
 * Any client that sends an invoke command: `LambdaClient` of
 * `@aws-sdk/client-lambda`, or a fake. The command carries the input in
 * `input`, as the SDK's commands do.
 */
export type LambdaClientLike = {
	send(command: { input: LambdaInvokeInput }): Promise<LambdaInvokeOutput>
}

/** The pull request's target: the handler runs in this process. */
export type LocalInvokerTarget = {
	/**
	 * The function of each handler, by `@Handler` class name — the `handler`
	 * its `*.handler.ts` entry exports. `Serverless.create` boots exactly one
	 * `@Handler` per process, so a test file invokes one handler.
	 */
	functions: Record<string, LambdaFunction>
	target: 'local'
}

/** A deployed stage: the handler's own function, through `lambda:Invoke`. */
export type StageInvokerTarget = {
	/**
	 * Sends the invoke. Omitted, a `LambdaClient` of the optional peer
	 * `@aws-sdk/client-lambda` is created with the default credential chain.
	 */
	client?: LambdaClientLike
	/** `WorkersModule.register({ project })` of the workers app. */
	project: string
	/** Region of the client created when `client` is omitted. */
	region?: string
	stage: string
	target: 'stage'
}

export type HandlerInvokerOptions<
	Declarations extends HandlerDeclarations = HandlerDeclarations,
> = (LocalInvokerTarget | StageInvokerTarget) & {
	handlers: Declarations
}

/** One `batchItemFailures` entry the handler reported. */
export type BatchItemFailure = {
	item_identifier: string
}

/** What one invocation answered. Keys are snake_case, like every key on the wire. */
export type HandlerInvocation = {
	/** The batch items the handler reported failed — the one record sent, or none. */
	batch_item_failures: BatchItemFailure[]
	/** Wall time of the call, invoke round trip included on a stage. */
	duration_milliseconds: number
	/** Set when the function threw. */
	error?: {
		message: string
		type: string
	}
	/** The deployed function's name on a stage, the class name locally. */
	function_name: string
	/** The function's response, through JSON as Lambda returns it. */
	result?: unknown
	/** `failed` when the function threw or reported a batch item failure. */
	status: 'failed' | 'succeeded'
}

export type HandlerInvoker<
	Declarations extends HandlerDeclarations = HandlerDeclarations,
> = {
	/**
	 * Sends the handler the event its real source would, waits for it to
	 * return and answers what it did. Effects after the return (an email
	 * delivered, a row a later consumer writes) are read with `eventually`.
	 */
	invoke(
		id: keyof Declarations & string,
		options?: InvocationOptions,
	): Promise<HandlerInvocation>
}

export type { S3Object }
