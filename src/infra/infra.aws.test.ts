import { afterEach, describe, expect, it, vi } from 'vitest'

import { createAwsPort } from '@/infra/infra.aws.js'
import { InfraError } from '@/infra/infra.errors.js'

/**
 * The SDK clients are optional peers. Vitest's module runner routes the
 * dynamic `import(specifier)` in loadSdk through its mock registry, so
 * `vi.doMock` with a factory stands in for the package whether or not it is
 * on disk. pnpm's auto-install-peers puts it on disk in CI, so the
 * not-installed case is a factory that throws, as a missing package does,
 * rather than the real absence it would only be on some machines.
 */

type Command = {
	input: Record<string, unknown>
	type: string
}

function command(type: string) {
	return class {
		readonly type = type
		constructor(readonly input: Record<string, unknown>) {}
	}
}

function mockSdk(options: {
	region?: string
	ssm?: (input: Record<string, unknown>) => unknown
	sts?: () => unknown
}) {
	const clients: {
		options: unknown
		sent: Command[]
		service: string
	}[] = []

	function client(service: string, respond: (cmd: Command) => unknown) {
		return class {
			readonly config = {
				region: async () => options.region ?? 'us-east-1',
			}
			readonly record: (typeof clients)[number]
			constructor(input: unknown) {
				this.record = {
					options: input,
					sent: [],
					service,
				}
				clients.push(this.record)
			}
			async send(cmd: Command) {
				this.record.sent.push(cmd)
				return respond(cmd)
			}
		}
	}

	vi.doMock('@aws-sdk/client-sts', () => ({
		GetCallerIdentityCommand: command('GetCallerIdentity'),
		STSClient: client(
			'sts',
			options.sts ??
				(() => ({
					Account: '123456789012',
					Arn: 'arn:aws:iam::123456789012:user/dev',
				})),
		),
	}))
	vi.doMock('@aws-sdk/client-ssm', () => ({
		GetParametersCommand: command('GetParameters'),
		SSMClient: client('ssm', (cmd) =>
			(
				options.ssm ??
				(() => ({
					Parameters: [],
				}))
			)(cmd.input),
		),
	}))

	return clients
}

afterEach(() => {
	vi.doUnmock('@aws-sdk/client-sts')
	vi.doUnmock('@aws-sdk/client-ssm')
	vi.doUnmock('@aws-sdk/client-dynamodb')
	vi.resetModules()
})

describe('createAwsPort', () => {
	it('throws an InfraError when the SDK is not installed', async () => {
		vi.doMock('@aws-sdk/client-sts', () => {
			throw new Error("Cannot find package '@aws-sdk/client-sts'")
		})

		const error = await createAwsPort().catch((caught: unknown) => caught)

		expect(error).toBeInstanceOf(InfraError)
		expect((error as InfraError).message).toBe(
			'@aws-sdk/client-sts is not installed — add @aws-sdk/client-ssm and @aws-sdk/client-sts to the workers app',
		)
	})

	it('builds both clients with the region when given, and none otherwise', async () => {
		const clients = mockSdk({})

		await createAwsPort('sa-east-1')
		await createAwsPort()

		expect(
			clients.map(({ options, service }) => [
				service,
				options,
			]),
		).toEqual([
			[
				'sts',
				{
					region: 'sa-east-1',
				},
			],
			[
				'ssm',
				{
					region: 'sa-east-1',
				},
			],
			[
				'sts',
				{},
			],
			[
				'ssm',
				{},
			],
		])
	})

	describe('identity', () => {
		it('returns account, ARN and the resolved region', async () => {
			const clients = mockSdk({
				region: 'eu-west-1',
			})
			const port = await createAwsPort()

			expect(await port.identity()).toEqual({
				account: '123456789012',
				arn: 'arn:aws:iam::123456789012:user/dev',
				region: 'eu-west-1',
			})
			expect(clients[0].sent).toEqual([
				{
					input: {},
					type: 'GetCallerIdentity',
				},
			])
		})

		it('turns a credentials failure into an InfraError with the cause', async () => {
			mockSdk({
				sts: () => {
					throw new Error('Token is expired')
				},
			})
			const port = await createAwsPort()

			const error = await port.identity().catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(InfraError)
			expect((error as InfraError).message).toContain(
				'No usable AWS credentials',
			)
			expect((error as InfraError).details).toEqual([
				'Token is expired',
			])
		})
	})

	describe('parameters', () => {
		it('asks for at most 10 names per call, decrypted', async () => {
			const names = Array.from(
				{
					length: 23,
				},
				(_, index) => `/acme/dev/KEY_${String(index).padStart(2, '0')}`,
			)
			const clients = mockSdk({
				ssm: (input) => ({
					Parameters: (input.Names as string[]).map((name) => ({
						Name: name,
						Value: `v${name.slice(-2)}`,
					})),
				}),
			})
			const port = await createAwsPort()

			const result = await port.parameters(names)

			const sent = clients[1].sent
			expect(sent.map(({ input }) => (input.Names as string[]).length)).toEqual(
				[
					10,
					10,
					3,
				],
			)
			expect(sent.every(({ input }) => input.WithDecryption === true)).toBe(
				true,
			)
			expect(sent.flatMap(({ input }) => input.Names as string[])).toEqual(
				names,
			)
			expect(result.missing).toEqual([])
			expect(result.values['/acme/dev/KEY_22']).toBe('v22')
			expect(Object.keys(result.values)).toHaveLength(23)
		})

		it('reports InvalidParameters as missing, sorted, across batches', async () => {
			const names = Array.from(
				{
					length: 12,
				},
				(_, index) => `/acme/dev/K${String(index).padStart(2, '0')}`,
			)
			mockSdk({
				ssm: (input) => {
					const batch = input.Names as string[]
					return {
						InvalidParameters: batch.filter((name) =>
							[
								'/acme/dev/K11',
								'/acme/dev/K03',
							].includes(name),
						),
						Parameters: batch
							.filter(
								(name) => name !== '/acme/dev/K11' && name !== '/acme/dev/K03',
							)
							.map((name) => ({
								Name: name,
								Value: 'x',
							})),
					}
				},
			})
			const port = await createAwsPort()

			const result = await port.parameters(names)

			expect(result.missing).toEqual([
				'/acme/dev/K03',
				'/acme/dev/K11',
			])
			expect(Object.keys(result.values)).toHaveLength(10)
		})

		it('tolerates responses without Parameters or InvalidParameters', async () => {
			mockSdk({
				ssm: () => ({}),
			})
			const port = await createAwsPort()

			expect(
				await port.parameters([
					'/acme/dev/A',
				]),
			).toEqual({
				missing: [],
				values: {},
			})
		})

		it('makes no call for no names', async () => {
			const clients = mockSdk({})
			const port = await createAwsPort()

			expect(await port.parameters([])).toEqual({
				missing: [],
				values: {},
			})
			expect(clients[1].sent).toEqual([])
		})

		// BUG infra.aws.ts:90 — unlike identity(), parameters() does not wrap
		// SDK failures: an AccessDenied on ssm:GetParameters (or a KMS decrypt
		// error) escapes as a raw SDK error, which runCli rethrows, so the
		// CLI crashes with a stack trace instead of a "✗ ..." line and exit 1.
		it('turns an SSM failure into an InfraError', async () => {
			mockSdk({
				ssm: () => {
					throw new Error('AccessDeniedException')
				},
			})
			const port = await createAwsPort()

			await expect(
				port.parameters([
					'/acme/dev/A',
				]),
			).rejects.toBeInstanceOf(InfraError)
		})
	})

	describe('tableExists', () => {
		function mockDynamo(respond: (input: Record<string, unknown>) => unknown) {
			const sent: Command[] = []
			const built: unknown[] = []
			vi.doMock('@aws-sdk/client-dynamodb', () => ({
				DescribeTableCommand: command('DescribeTable'),
				DynamoDBClient: class {
					constructor(input: unknown) {
						built.push(input)
					}
					async send(cmd: Command) {
						sent.push(cmd)
						return respond(cmd.input)
					}
				},
			}))
			return {
				built,
				sent,
			}
		}

		function named(name: string, message = name) {
			const error = new Error(message)
			error.name = name
			return error
		}

		it('describes the table by name, in the port region, and says it exists', async () => {
			mockSdk({})
			const dynamo = mockDynamo(() => ({
				Table: {
					TableStatus: 'ACTIVE',
				},
			}))
			const port = await createAwsPort('sa-east-1')

			expect(await port.tableExists('dev-acme-idempotency-table')).toBe(true)
			expect(dynamo.built).toEqual([
				{
					region: 'sa-east-1',
				},
			])
			expect(dynamo.sent).toEqual([
				{
					input: {
						TableName: 'dev-acme-idempotency-table',
					},
					type: 'DescribeTable',
				},
			])
		})

		it('says it does not exist on ResourceNotFoundException', async () => {
			mockSdk({})
			mockDynamo(() => {
				throw named('ResourceNotFoundException')
			})
			const port = await createAwsPort()

			expect(await port.tableExists('dev-acme-idempotency-table')).toBe(false)
		})

		it('turns any other failure into an InfraError naming dynamodb:DescribeTable', async () => {
			mockSdk({})
			mockDynamo(() => {
				throw named('AccessDeniedException', 'not authorized')
			})
			const port = await createAwsPort()

			const error = await port
				.tableExists('dev-acme-idempotency-table')
				.catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(InfraError)
			expect((error as InfraError).message).toContain('dynamodb:DescribeTable')
			expect((error as InfraError).details).toEqual([
				'not authorized',
			])
		})

		it('loads the DynamoDB client only when asked, and names it when missing', async () => {
			mockSdk({})
			vi.doMock('@aws-sdk/client-dynamodb', () => {
				throw new Error("Cannot find package '@aws-sdk/client-dynamodb'")
			})
			const port = await createAwsPort()

			const error = await port
				.tableExists('dev-acme-idempotency-table')
				.catch((caught: unknown) => caught)

			expect(error).toBeInstanceOf(InfraError)
			expect((error as InfraError).message).toBe(
				'@aws-sdk/client-dynamodb is not installed — add it to the workers app (its consumers deduplicate through it)',
			)
		})
	})
})
