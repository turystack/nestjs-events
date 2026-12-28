import { GetParametersCommand, SSMClient } from '@aws-sdk/client-ssm'

/** SSM `GetParameters` accepts at most ten names per call. */
const NAMES_PER_CALL = 10

/**
 * SSM answers 40 calls a second per account by default, and a deploy cools
 * every function at once: the SDK's own backoff spreads the reads over it.
 */
const MAXIMUM_ATTEMPTS = 10

/**
 * The decrypted values by full name; a name SSM does not hold is left out.
 * Loaded on a cold start that has secrets to read, never by a static import:
 * a process without them needs no SSM client.
 */
export async function readParameters(
	names: readonly string[],
): Promise<Map<string, string>> {
	const client = new SSMClient({
		maxAttempts: MAXIMUM_ATTEMPTS,
	})
	const batches: string[][] = []
	for (let index = 0; index < names.length; index += NAMES_PER_CALL) {
		batches.push(names.slice(index, index + NAMES_PER_CALL))
	}
	const answers = await Promise.all(
		batches.map((batch) =>
			client.send(
				new GetParametersCommand({
					Names: batch,
					WithDecryption: true,
				}),
			),
		),
	)
	return new Map(
		answers.flatMap(({ Parameters = [] }) =>
			Parameters.map(
				({
					Name,
					Value,
				}): [
					string,
					string,
				] => [
					Name,
					Value,
				],
			),
		),
	)
}
