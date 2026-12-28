import { InfraError } from '@/infra/infra.errors.js'

/** The AWS questions the CLI asks before handing over to SST. */
export type AwsPort = {
	/** Who the ambient credentials are, and the region they resolve to. */
	identity(): Promise<{
		account: string
		arn: string
		region: string
	}>
	/** Decrypted values by full name; names SSM does not have come back in `missing`. */
	parameters(names: string[]): Promise<{
		missing: string[]
		values: Record<string, string>
	}>
	/**
	 * Whether a DynamoDB table of this name exists (`DescribeTable`); a
	 * `ResourceNotFoundException` is `false`, any other failure throws.
	 */
	tableExists(name: string): Promise<boolean>
}

type SdkClient = {
	config: {
		region: () => Promise<string>
	}
	send: (command: unknown) => Promise<unknown>
}

type SdkModule = Record<string, new (input: object) => SdkClient>

/** SSM `GetParameters` accepts at most ten names per call. */
const SSM_BATCH = 10

/**
 * Loads an optional SDK peer. The specifier sits in a variable so the build
 * does not require the package: only the workers app that deploys installs it.
 */
async function loadSdk(
	name: string,
	hint = 'add @aws-sdk/client-ssm and @aws-sdk/client-sts to the workers app',
): Promise<SdkModule> {
	const specifier = name
	try {
		return (await import(specifier)) as SdkModule
	} catch {
		throw new InfraError(`${name} is not installed — ${hint}`)
	}
}

/**
 * AWS port backed by the SDK's default credential chain — `AWS_PROFILE`,
 * SSO cache, env keys or the CI role. The CLI never logs in: no credentials
 * means it stops and says how to authenticate.
 */
export async function createAwsPort(region?: string): Promise<AwsPort> {
	const sts = await loadSdk('@aws-sdk/client-sts')
	const ssm = await loadSdk('@aws-sdk/client-ssm')
	const options = region
		? {
				region,
			}
		: {}
	const stsClient = new sts.STSClient(options)
	const ssmClient = new ssm.SSMClient(options)

	return {
		async identity() {
			try {
				const result = (await stsClient.send(
					new sts.GetCallerIdentityCommand({}),
				)) as {
					Account: string
					Arn: string
				}
				return {
					account: result.Account,
					arn: result.Arn,
					region: await stsClient.config.region(),
				}
			} catch (error) {
				throw new InfraError(
					'No usable AWS credentials — authenticate first (e.g. `aws sso login --profile <profile>`) and pass --profile or set AWS_PROFILE',
					[
						(error as Error).message,
					],
				)
			}
		},

		async parameters(names) {
			const values: Record<string, string> = {}
			const missing: string[] = []

			for (let index = 0; index < names.length; index += SSM_BATCH) {
				const result = (await ssmClient
					.send(
						new ssm.GetParametersCommand({
							Names: names.slice(index, index + SSM_BATCH),
							WithDecryption: true,
						}),
					)
					.catch((error: Error) => {
						throw new InfraError(
							'Could not read the env values from SSM — the credentials need ssm:GetParameters (and ssm:GetParameter for the deploy) plus kms:Decrypt on the parameters',
							[
								error.message,
							],
						)
					})) as {
					InvalidParameters?: string[]
					Parameters?: {
						Name: string
						Value: string
					}[]
				}
				for (const parameter of result.Parameters ?? []) {
					values[parameter.Name] = parameter.Value
				}
				missing.push(...(result.InvalidParameters ?? []))
			}

			return {
				missing: missing.sort(),
				values,
			}
		},

		async tableExists(name) {
			// loaded on first use: only a deploy whose table may already exist asks
			const dynamodb = await loadSdk(
				'@aws-sdk/client-dynamodb',
				'add it to the workers app (its consumers deduplicate through it)',
			)
			const client = new dynamodb.DynamoDBClient(options)
			try {
				await client.send(
					new dynamodb.DescribeTableCommand({
						TableName: name,
					}),
				)
				return true
			} catch (error) {
				if ((error as Error).name === 'ResourceNotFoundException') {
					return false
				}
				throw new InfraError(
					`Could not check whether the DynamoDB table ${name} exists — the credentials need dynamodb:DescribeTable on it`,
					[
						(error as Error).message,
					],
				)
			}
		},
	}
}
