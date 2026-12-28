/**
 * What `aws.parameters.ts` uses of the SSM client. The package is an optional
 * peer the workers app installs, so this library compiles without it.
 */
declare module '@aws-sdk/client-ssm' {
	export class GetParametersCommand {
		constructor(input: {
			Names: string[]
			WithDecryption: boolean
		})
	}

	export class SSMClient {
		constructor(configuration: object)
		send(command: GetParametersCommand): Promise<{
			Parameters?: {
				Name: string
				Value: string
			}[]
		}>
	}
}
