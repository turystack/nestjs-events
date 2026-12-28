import type {
	LambdaClientLike,
	LambdaInvokeInput,
	LambdaInvokeOutput,
} from '@/testing/testing.types.js'

/** The optional peer the stage target sends through. */
export const LAMBDA_SDK = '@aws-sdk/client-lambda'

/** The two classes of `@aws-sdk/client-lambda` the invoker uses. */
type LambdaSdk = {
	InvokeCommand: new (
		input: LambdaInvokeInput,
	) => {
		input: LambdaInvokeInput
	}
	LambdaClient: new (configuration: { region?: string }) => LambdaClientLike
}

let loading: Promise<LambdaSdk | undefined> | undefined

/**
 * `@aws-sdk/client-lambda`, or `undefined` when it is not installed. The
 * specifier sits in a variable so the build never requires the package: only
 * the suite that invokes a stage installs it.
 */
export function loadLambdaSdk(): Promise<LambdaSdk | undefined> {
	loading ??= (async () => {
		const specifier = LAMBDA_SDK
		try {
			return (await import(specifier)) as LambdaSdk
		} catch {
			return undefined
		}
	})()
	return loading
}

/**
 * Invokes one function synchronously (`RequestResponse`). A given client
 * receives the SDK's `InvokeCommand` when the SDK is installed, and a plain
 * `{ input }` — the same shape — when it is not, as with a fake.
 */
export async function invokeFunction(
	input: {
		event: unknown
		functionName: string
	},
	target: {
		client?: LambdaClientLike
		region?: string
	},
): Promise<LambdaInvokeOutput> {
	const sdk = await loadLambdaSdk()
	const client =
		target.client ??
		(sdk
			? new sdk.LambdaClient(
					target.region
						? {
								region: target.region,
							}
						: {},
				)
			: undefined)

	if (!client) {
		throw new Error(
			`${LAMBDA_SDK} is not installed — add it to the e2e project, or pass a client to the stage target`,
		)
	}

	const invokeInput: LambdaInvokeInput = {
		FunctionName: input.functionName,
		InvocationType: 'RequestResponse',
		Payload: new TextEncoder().encode(JSON.stringify(input.event)),
	}
	const command = sdk
		? new sdk.InvokeCommand(invokeInput)
		: {
				input: invokeInput,
			}

	try {
		return await client.send(command)
	} catch (error) {
		throw new Error(
			`lambda:Invoke of ${input.functionName} failed: ${(error as Error).message}`,
			{
				cause: error,
			},
		)
	}
}
