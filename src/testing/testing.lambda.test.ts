import { describe, expect, it, vi } from 'vitest'

import { invokeFunction } from '@/testing/testing.lambda.js'

const sdk = vi.hoisted(() => {
	const configurations: unknown[] = []
	const send = vi.fn(async (_command: unknown) => ({
		StatusCode: 200,
	}))
	class InvokeCommand {
		constructor(readonly input: unknown) {}
	}
	class LambdaClient {
		constructor(configuration: unknown) {
			configurations.push(configuration)
		}
		send = send
	}
	return {
		configurations,
		InvokeCommand,
		LambdaClient,
		send,
	}
})

/** The optional peer, installed: the invoker builds its client and command from it. */
vi.mock('@aws-sdk/client-lambda', () => ({
	InvokeCommand: sdk.InvokeCommand,
	LambdaClient: sdk.LambdaClient,
}))

describe('invokeFunction with @aws-sdk/client-lambda installed', () => {
	it('creates a LambdaClient in the region and sends it an InvokeCommand', async () => {
		const output = await invokeFunction(
			{
				event: {
					hello: 'world',
				},
				functionName: 'dev-acme-NotifyOrderHandler',
			},
			{
				region: 'us-east-1',
			},
		)

		expect(output).toEqual({
			StatusCode: 200,
		})
		expect(sdk.configurations).toEqual([
			{
				region: 'us-east-1',
			},
		])
		const [command] = sdk.send.mock.calls[0] as [
			InstanceType<typeof sdk.InvokeCommand>,
		]
		expect(command).toBeInstanceOf(sdk.InvokeCommand)
		expect(command.input).toEqual({
			FunctionName: 'dev-acme-NotifyOrderHandler',
			InvocationType: 'RequestResponse',
			Payload: new TextEncoder().encode('{"hello":"world"}'),
		})
	})

	it('hands a given client the SDK command, and creates a region-less client otherwise', async () => {
		const send = vi.fn(async () => ({
			StatusCode: 200,
		}))

		await invokeFunction(
			{
				event: {},
				functionName: 'dev-acme-NotifyOrderHandler',
			},
			{
				client: {
					send,
				},
			},
		)
		await invokeFunction(
			{
				event: {},
				functionName: 'dev-acme-NotifyOrderHandler',
			},
			{},
		)

		expect(send.mock.calls[0]).toEqual([
			expect.any(sdk.InvokeCommand),
		])
		expect(sdk.configurations.at(-1)).toEqual({})
	})
})
