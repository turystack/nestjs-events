import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	codeSha256,
	createLocalAwsPort,
	LOCAL_SDK_PACKAGES,
	type LocalSdk,
	type LocalSdkModule,
	loadLocalSdk,
} from '@/infra/infra.local.aws.js'

type Sent = {
	client: string
	command: string
	input: Record<string, unknown>
}

/**
 * The SDK replaced: every client records the options it was built with, and
 * `send` answers each command from `answers` (a function of the input) —
 * throwing an error named like the SDK's when the answer is an Error.
 */
function fakeSdk(
	answers: Record<string, (input: Record<string, unknown>) => unknown>,
) {
	const sent: Sent[] = []
	const clients: Record<string, unknown>[] = []
	const moduleOf = (client: string): LocalSdkModule =>
		new Proxy(
			{},
			{
				get(_target, property: string) {
					if (property.endsWith('Client')) {
						return class {
							constructor(options: Record<string, unknown>) {
								clients.push({
									client: property,
									...options,
								})
							}
							async send(command: {
								name: string
								input: Record<string, unknown>
							}) {
								sent.push({
									client,
									command: command.name,
									input: command.input,
								})
								const answer = answers[command.name]?.(command.input)
								if (answer instanceof Error) {
									throw answer
								}
								return answer ?? {}
							}
						}
					}
					const name = property.replace(/Command$/, '')
					return class {
						name = name
						constructor(readonly input: Record<string, unknown>) {}
					}
				},
			},
		) as LocalSdkModule
	const sdk = Object.fromEntries(
		Object.keys(LOCAL_SDK_PACKAGES).map((key) => [
			key,
			moduleOf(key),
		]),
	) as LocalSdk
	return {
		clients,
		sdk,
		sent,
	}
}

const named = (name: string) =>
	Object.assign(new Error(name), {
		name,
	})

const TARGET = {
	endpoint: 'http://127.0.0.1:4566',
	region: 'us-east-1',
}

const FUNCTION = {
	architecture: 'arm64' as const,
	environment: {
		A: '1',
	},
	handler: 'eml-send-email.handler',
	memoryMegabytes: 512,
	name: 'local-acme-eml-send-email-fn',
	role: 'arn:role',
	runtime: 'nodejs24.x',
	timeoutSeconds: 30,
	zip: new Uint8Array([
		1,
		2,
		3,
	]),
}
const RULE = {
	bus: 'local-acme-bus',
	name: 'local-acme-bil-notify-rule',
	pattern: '{"detail-type":["a"]}',
	target: {
		arn: 'arn:fn',
		id: 'function',
		isFunction: true,
	},
}

describe('createLocalAwsPort — every client on the emulator, with its keys', () => {
	it('builds every client on the endpoint with test/test, never the default chain', () => {
		const { clients, sdk } = fakeSdk({})
		createLocalAwsPort(TARGET, sdk)
		expect(clients).toHaveLength(9)
		for (const client of clients) {
			expect(client).toMatchObject({
				credentials: {
					accessKeyId: 'test',
					secretAccessKey: 'test',
				},
				endpoint: 'http://127.0.0.1:4566',
				region: 'us-east-1',
			})
		}
	})

	it('creates a missing bus, keeps an existing one', async () => {
		const missing = fakeSdk({
			CreateEventBus: () => ({
				EventBusArn: 'arn:bus',
			}),
			DescribeEventBus: () => named('ResourceNotFoundException'),
		})
		await expect(
			createLocalAwsPort(TARGET, missing.sdk).ensureBus('local-acme-bus'),
		).resolves.toEqual({
			action: 'created',
			arn: 'arn:bus',
		})
		const present = fakeSdk({
			DescribeEventBus: () => ({
				Arn: 'arn:bus',
			}),
		})
		await expect(
			createLocalAwsPort(TARGET, present.sdk).ensureBus('local-acme-bus'),
		).resolves.toEqual({
			action: 'unchanged',
			arn: 'arn:bus',
		})
		expect(present.sent.map((item) => item.command)).toEqual([
			'DescribeEventBus',
		])
	})

	it('rethrows an error that is not "not found"', async () => {
		const { sdk } = fakeSdk({
			DescribeEventBus: () => named('AccessDeniedException'),
		})
		await expect(
			createLocalAwsPort(TARGET, sdk).ensureBus('local-acme-bus'),
		).rejects.toThrow('AccessDeniedException')
	})

	it('sets only the queue attributes that differ, comparing JSON parsed', async () => {
		const { sdk, sent } = fakeSdk({
			GetQueueAttributes: (input) =>
				(input.AttributeNames as string[])[0] === 'QueueArn'
					? {
							Attributes: {
								QueueArn: 'arn:q',
							},
						}
					: {
							Attributes: {
								RedrivePolicy:
									'{"maxReceiveCount":"4","deadLetterTargetArn":"arn:dlq"}',
								VisibilityTimeout: '30',
							},
						},
			GetQueueUrl: () => ({
				QueueUrl: 'http://floci:4566/000000000000/q',
			}),
			ListQueueTags: () => ({
				Tags: {
					'turystack:local': 'local-acme',
				},
			}),
		})
		const result = await createLocalAwsPort(TARGET, sdk).ensureQueue({
			attributes: {
				RedrivePolicy: JSON.stringify({
					deadLetterTargetArn: 'arn:dlq',
					maxReceiveCount: 4,
				}),
				VisibilityTimeout: '180',
			},
			name: 'q',
			owner: 'local-acme',
		})
		expect(result).toEqual({
			action: 'updated',
			arn: 'arn:q',
			url: 'http://floci:4566/000000000000/q',
		})
		expect(
			sent.find((item) => item.command === 'SetQueueAttributes')?.input,
		).toEqual({
			Attributes: {
				VisibilityTimeout: '180',
			},
			QueueUrl: 'http://floci:4566/000000000000/q',
		})
	})

	it('creates a missing queue with every attribute and its sender policy', async () => {
		const { sdk, sent } = fakeSdk({
			CreateQueue: () => ({
				QueueUrl: 'http://floci:4566/000000000000/q',
			}),
			GetQueueAttributes: () => ({
				Attributes: {
					QueueArn: 'arn:q',
				},
			}),
			GetQueueUrl: () => named('QueueDoesNotExist'),
		})
		const result = await createLocalAwsPort(TARGET, sdk).ensureQueue({
			attributes: {
				VisibilityTimeout: '180',
			},
			name: 'q',
			owner: 'local-acme',
			sender: 'arn:rule',
		})
		expect(result.action).toBe('created')
		const created = sent.find((item) => item.command === 'CreateQueue')
			?.input as {
			Attributes: Record<string, string>
		}
		expect(created.Attributes.VisibilityTimeout).toBe('180')
		expect(
			sent.find((item) => item.command === 'CreateQueue')?.input.tags,
		).toEqual({
			'turystack:local': 'local-acme',
		})
		expect(JSON.parse(created.Attributes.Policy).Statement[0]).toMatchObject({
			Action: 'sqs:SendMessage',
			Condition: {
				ArnEquals: {
					'aws:SourceArn': 'arn:rule',
				},
			},
		})
	})

	it('creates a missing function with its bundle and handler string', async () => {
		const { sdk, sent } = fakeSdk({
			CreateFunction: () => ({
				FunctionArn: 'arn:fn',
			}),
			GetFunction: () => named('ResourceNotFoundException'),
			GetFunctionConfiguration: () => ({
				State: 'Active',
			}),
		})
		const result = await createLocalAwsPort(TARGET, sdk, {
			pollMilliseconds: 0,
		}).ensureFunction(FUNCTION)
		expect(result).toEqual({
			action: 'created',
			arn: 'arn:fn',
		})
		expect(
			sent.find((item) => item.command === 'CreateFunction')?.input,
		).toMatchObject({
			Architectures: [
				'arm64',
			],
			Code: {
				ZipFile: FUNCTION.zip,
			},
			Handler: 'eml-send-email.handler',
			Runtime: 'nodejs24.x',
		})
	})

	it('leaves an identical function alone, updates only what changed', async () => {
		const current = {
			Architectures: [
				'arm64',
			],
			CodeSha256: codeSha256(FUNCTION.zip),
			Environment: {
				Variables: {
					A: '1',
				},
			},
			FunctionArn: 'arn:fn',
			Handler: 'eml-send-email.handler',
			MemorySize: 512,
			Role: 'arn:role',
			Runtime: 'nodejs24.x',
			State: 'Active',
			Timeout: 30,
		}
		const same = fakeSdk({
			GetFunction: () => ({
				Configuration: current,
			}),
			GetFunctionConfiguration: () => current,
			GetFunctionEventInvokeConfig: () => named('ResourceNotFoundException'),
		})
		await expect(
			createLocalAwsPort(TARGET, same.sdk, {
				pollMilliseconds: 0,
			}).ensureFunction(FUNCTION),
		).resolves.toMatchObject({
			action: 'unchanged',
		})
		expect(same.sent.map((item) => item.command)).toEqual([
			'GetFunction',
			'GetFunctionEventInvokeConfig',
		])

		const changed = fakeSdk({
			GetFunction: () => ({
				Configuration: current,
			}),
			GetFunctionConfiguration: () => current,
		})
		await createLocalAwsPort(TARGET, changed.sdk, {
			pollMilliseconds: 0,
		}).ensureFunction({
			...FUNCTION,
			zip: new Uint8Array([
				9,
			]),
		})
		const commands = changed.sent.map((item) => item.command)
		expect(commands).toContain('UpdateFunctionCode')
		expect(commands).not.toContain('UpdateFunctionConfiguration')
	})

	it('gives a function target the bus’s permission, tolerating one already there', async () => {
		const { sdk, sent } = fakeSdk({
			AddPermission: () => named('ResourceConflictException'),
			DescribeRule: () => named('ResourceNotFoundException'),
			ListTargetsByRule: () => ({
				Targets: [],
			}),
			PutRule: () => ({
				RuleArn: 'arn:rule',
			}),
		})
		const result = await createLocalAwsPort(TARGET, sdk).ensureRule({
			bus: 'local-acme-bus',
			name: 'local-acme-bil-notify-rule',
			pattern: '{"detail-type":["a"]}',
			target: {
				arn: 'arn:fn',
				id: 'function',
				isFunction: true,
			},
		})
		expect(result.action).toBe('created')
		expect(sent.map((item) => item.command)).toEqual([
			'DescribeRule',
			'PutRule',
			'ListTargetsByRule',
			'PutTargets',
			'AddPermission',
		])
	})

	it('creates a mapping with partial batch responses, updates one that differs', async () => {
		const missing = fakeSdk({
			CreateEventSourceMapping: () => ({
				State: 'Creating',
			}),
			ListEventSourceMappings: () => ({
				EventSourceMappings: [],
			}),
		})
		await createLocalAwsPort(TARGET, missing.sdk).ensureMapping({
			batchSize: 10,
			function: 'fn',
			maxConcurrency: 5,
			queueArn: 'arn:q',
		})
		expect(
			missing.sent.find((item) => item.command === 'CreateEventSourceMapping')
				?.input,
		).toMatchObject({
			BatchSize: 10,
			FunctionResponseTypes: [
				'ReportBatchItemFailures',
			],
			ScalingConfig: {
				MaximumConcurrency: 5,
			},
		})

		const differs = fakeSdk({
			ListEventSourceMappings: () => ({
				EventSourceMappings: [
					{
						BatchSize: 1,
						State: 'Enabled',
						UUID: 'u-1',
					},
				],
			}),
			UpdateEventSourceMapping: () => ({
				State: 'Updating',
			}),
		})
		await expect(
			createLocalAwsPort(TARGET, differs.sdk).ensureMapping({
				batchSize: 10,
				function: 'fn',
				queueArn: 'arn:q',
			}),
		).resolves.toEqual({
			action: 'updated',
			state: 'Updating',
		})
	})

	it('removes a function’s mappings before the function, a rule’s targets before the rule', async () => {
		const { sdk, sent } = fakeSdk({
			ListEventSourceMappings: () => ({
				EventSourceMappings: [
					{
						UUID: 'u-1',
					},
				],
			}),
			ListTargetsByRule: () => ({
				Targets: [
					{
						Id: 'queue',
					},
				],
			}),
		})
		const port = createLocalAwsPort(TARGET, sdk)
		await port.removeFunction('old-fn')
		await port.removeRule('bus', 'old-rule')
		expect(sent.map((item) => item.command)).toEqual([
			'ListEventSourceMappings',
			'DeleteEventSourceMapping',
			'DeleteFunction',
			'ListTargetsByRule',
			'RemoveTargets',
			'DeleteRule',
		])
	})

	it('lists what holds the prefix with its proof of ownership, every queue page', async () => {
		const { sdk, sent } = fakeSdk({
			DescribeLogGroups: () => ({
				logGroups: [
					{
						logGroupName: '/aws/lambda/local-acme-x-fn',
					},
				],
			}),
			GetSchedule: () => ({
				Target: {
					RoleArn: 'arn:aws:iam::000000000000:role/local-acme-workers-role',
				},
			}),
			ListFunctions: () => ({
				Functions: [
					{
						FunctionName: 'local-acme-x-fn',
						Role: 'arn:aws:iam::000000000000:role/local-acme-workers-role',
					},
					{
						FunctionName: 'dev-other-y-fn',
						Role: 'arn:aws:iam::000000000000:role/dev-other-workers-role',
					},
				],
			}),
			ListQueues: (input) =>
				input.NextToken === 'page-2'
					? {
							QueueUrls: [
								'http://floci:4566/000000000000/local-acme-z-q',
							],
						}
					: {
							NextToken: 'page-2',
							QueueUrls: [
								'http://floci:4566/000000000000/local-acme-x-q',
							],
						},
			ListQueueTags: (input) =>
				String(input.QueueUrl).endsWith('local-acme-x-q')
					? {
							Tags: {
								'turystack:local': 'local-acme',
							},
						}
					: {},
			ListRules: () => ({
				Rules: [
					{
						Name: 'local-acme-x-rule',
					},
				],
			}),
			ListSchedules: () => ({
				Schedules: [
					{
						Name: 'local-acme-x-sch',
					},
				],
			}),
			ListTagsLogGroup: () => ({
				tags: {
					'turystack:local': 'local-acme',
				},
			}),
		})
		await expect(
			createLocalAwsPort(TARGET, sdk).inventory({
				bus: 'local-acme-bus',
				prefix: 'local-acme-',
			}),
		).resolves.toEqual({
			functions: [
				{
					name: 'local-acme-x-fn',
					role: 'arn:aws:iam::000000000000:role/local-acme-workers-role',
				},
			],
			logGroups: [
				{
					name: '/aws/lambda/local-acme-x-fn',
					owner: 'local-acme',
				},
			],
			queues: [
				{
					name: 'local-acme-x-q',
					owner: 'local-acme',
				},
				{
					name: 'local-acme-z-q',
					owner: undefined,
				},
			],
			rules: [
				'local-acme-x-rule',
			],
			schedules: [
				{
					name: 'local-acme-x-sch',
					role: 'arn:aws:iam::000000000000:role/local-acme-workers-role',
				},
			],
		})
		// schedules from the group they are created in and deleted from — a
		// same-named schedule of another group is never deleted by mistake
		expect(
			sent.find((call) => call.command === 'ListSchedules')?.input,
		).toEqual({
			GroupName: 'default',
			NamePrefix: 'local-acme-',
		})
		// past 1000 queues: SQS pages only when MaxResults is given
		expect(
			sent
				.filter((call) => call.command === 'ListQueues')
				.map((call) => call.input),
		).toEqual([
			{
				MaxResults: 1000,
				QueueNamePrefix: 'local-acme-',
			},
			{
				MaxResults: 1000,
				NextToken: 'page-2',
				QueueNamePrefix: 'local-acme-',
			},
		])
	})

	it('tags an existing queue and log group that lack the owner tag, once', async () => {
		const queue = fakeSdk({
			GetQueueAttributes: () => ({
				Attributes: {
					MessageRetentionPeriod: '1209600',
					QueueArn: 'arn:q',
				},
			}),
			GetQueueUrl: () => ({
				QueueUrl: 'http://floci:4566/000000000000/q',
			}),
			ListQueueTags: () => ({}),
		})
		await expect(
			createLocalAwsPort(TARGET, queue.sdk).ensureQueue({
				attributes: {
					MessageRetentionPeriod: '1209600',
				},
				name: 'q',
				owner: 'local-acme',
			}),
		).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			queue.sent.find((call) => call.command === 'TagQueue')?.input,
		).toEqual({
			QueueUrl: 'http://floci:4566/000000000000/q',
			Tags: {
				'turystack:local': 'local-acme',
			},
		})
		expect(queue.sent.map((call) => call.command)).not.toContain(
			'SetQueueAttributes',
		)

		const untagged = fakeSdk({
			CreateLogGroup: () => named('ResourceAlreadyExistsException'),
			ListTagsLogGroup: () => ({
				tags: {},
			}),
		})
		await expect(
			createLocalAwsPort(TARGET, untagged.sdk).ensureLogGroup(
				'/aws/lambda/x',
				'local-acme',
			),
		).resolves.toEqual({
			action: 'updated',
		})
		expect(untagged.sent.map((call) => call.command)).toEqual([
			'CreateLogGroup',
			'ListTagsLogGroup',
			'TagLogGroup',
		])
		const tagged = fakeSdk({
			CreateLogGroup: () => named('ResourceAlreadyExistsException'),
			ListTagsLogGroup: () => ({
				tags: {
					'turystack:local': 'local-acme',
				},
			}),
		})
		await expect(
			createLocalAwsPort(TARGET, tagged.sdk).ensureLogGroup(
				'/aws/lambda/x',
				'local-acme',
			),
		).resolves.toEqual({
			action: 'unchanged',
		})
		const created = fakeSdk({})
		await createLocalAwsPort(TARGET, created.sdk).ensureLogGroup(
			'/aws/lambda/x',
			'local-acme',
		)
		expect(created.sent[0].input).toEqual({
			logGroupName: '/aws/lambda/x',
			tags: {
				'turystack:local': 'local-acme',
			},
		})
	})
})

describe('createLocalAwsPort — drift from the plan is brought back', () => {
	const ZIP = new Uint8Array([
		1,
		2,
		3,
	])
	const PLANNED = {
		architecture: 'arm64' as const,
		environment: {},
		handler: 'eml-send-email.handler',
		memoryMegabytes: 512,
		name: 'local-acme-eml-send-email-fn',
		role: 'arn:role',
		runtime: 'nodejs24.x',
		timeoutSeconds: 30,
		zip: ZIP,
	}
	const deployed = (overrides: Record<string, unknown> = {}) => ({
		Architectures: [
			'arm64',
		],
		CodeSha256: codeSha256(ZIP),
		Environment: {
			Variables: {},
		},
		FunctionArn: 'arn:fn',
		Handler: 'eml-send-email.handler',
		MemorySize: 512,
		Role: 'arn:role',
		Runtime: 'nodejs24.x',
		State: 'Active',
		Timeout: 30,
		...overrides,
	})
	const functionSdk = (
		current: Record<string, unknown>,
		invokeConfig: unknown = named('ResourceNotFoundException'),
	) =>
		fakeSdk({
			GetFunction: () => ({
				Configuration: current,
			}),
			GetFunctionConfiguration: () => current,
			GetFunctionEventInvokeConfig: () => invokeConfig,
		})

	it('updates the code with the planned architecture when only the architecture differs', async () => {
		const { sdk, sent } = functionSdk(
			deployed({
				Architectures: [
					'x86_64',
				],
			}),
		)
		await expect(
			createLocalAwsPort(TARGET, sdk, {
				pollMilliseconds: 0,
			}).ensureFunction(PLANNED),
		).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			sent.find((call) => call.command === 'UpdateFunctionCode')?.input,
		).toEqual({
			Architectures: [
				'arm64',
			],
			FunctionName: PLANNED.name,
			ZipFile: ZIP,
		})
		expect(sent.map((call) => call.command)).not.toContain(
			'UpdateFunctionConfiguration',
		)
	})

	it('updates the configuration when only the runtime differs', async () => {
		const { sdk, sent } = functionSdk(
			deployed({
				Runtime: 'nodejs20.x',
			}),
		)
		await expect(
			createLocalAwsPort(TARGET, sdk, {
				pollMilliseconds: 0,
			}).ensureFunction(PLANNED),
		).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			sent.find((call) => call.command === 'UpdateFunctionConfiguration')
				?.input,
		).toMatchObject({
			Runtime: 'nodejs24.x',
		})
		expect(sent.map((call) => call.command)).not.toContain('UpdateFunctionCode')
	})

	it('deletes an async failure destination the plan no longer has', async () => {
		const { sdk, sent } = functionSdk(deployed(), {
			DestinationConfig: {
				OnFailure: {
					Destination: 'arn:old-dlq',
				},
			},
			MaximumRetryAttempts: 2,
		})
		await expect(
			createLocalAwsPort(TARGET, sdk, {
				pollMilliseconds: 0,
			}).ensureFunction(PLANNED),
		).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			sent.find((call) => call.command === 'DeleteFunctionEventInvokeConfig')
				?.input,
		).toEqual({
			FunctionName: PLANNED.name,
		})
	})

	it('puts the async failure only when it differs', async () => {
		const failure = {
			asyncFailure: {
				destination: 'arn:dlq',
				retries: 2,
			},
		}
		const same = functionSdk(deployed(), {
			DestinationConfig: {
				OnFailure: {
					Destination: 'arn:dlq',
				},
			},
			MaximumRetryAttempts: 2,
		})
		await expect(
			createLocalAwsPort(TARGET, same.sdk, {
				pollMilliseconds: 0,
			}).ensureFunction({
				...PLANNED,
				...failure,
			}),
		).resolves.toMatchObject({
			action: 'unchanged',
		})
		expect(same.sent.map((call) => call.command)).not.toContain(
			'PutFunctionEventInvokeConfig',
		)
		const missing = functionSdk(deployed())
		await expect(
			createLocalAwsPort(TARGET, missing.sdk, {
				pollMilliseconds: 0,
			}).ensureFunction({
				...PLANNED,
				...failure,
			}),
		).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			missing.sent.find(
				(call) => call.command === 'PutFunctionEventInvokeConfig',
			)?.input,
		).toEqual({
			DestinationConfig: {
				OnFailure: {
					Destination: 'arn:dlq',
				},
			},
			FunctionName: PLANNED.name,
			MaximumRetryAttempts: 2,
		})
	})

	it('clears a maxConcurrency the plan dropped, then reports the mapping unchanged', async () => {
		let concurrency: number | undefined = 5
		const { sdk, sent } = fakeSdk({
			ListEventSourceMappings: () => ({
				EventSourceMappings: [
					{
						BatchSize: 10,
						MaximumBatchingWindowInSeconds: 0,
						State: 'Enabled',
						UUID: 'u-1',
						...(concurrency !== undefined && {
							ScalingConfig: {
								MaximumConcurrency: concurrency,
							},
						}),
					},
				],
			}),
			UpdateEventSourceMapping: (input) => {
				const scaling = input.ScalingConfig as
					| {
							MaximumConcurrency?: number
					  }
					| undefined
				if (scaling) {
					concurrency = scaling.MaximumConcurrency
				}
				return {
					State: 'Updating',
				}
			},
		})
		const port = createLocalAwsPort(TARGET, sdk)
		const planned = {
			batchSize: 10,
			function: 'fn',
			queueArn: 'arn:q',
		}
		await expect(port.ensureMapping(planned)).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			sent.find((call) => call.command === 'UpdateEventSourceMapping')?.input,
		).toEqual({
			BatchSize: 10,
			MaximumBatchingWindowInSeconds: 0,
			ScalingConfig: {},
			UUID: 'u-1',
		})
		await expect(port.ensureMapping(planned)).resolves.toMatchObject({
			action: 'unchanged',
		})
	})

	it('updates a schedule whose dead-letter queue differs', async () => {
		const input = {
			dlqArn: 'arn:new-dlq',
			expression: 'rate(1 day)',
			functionArn: 'arn:fn',
			input: '{}',
			name: 'local-acme-bil-expire-sch',
			roleArn: 'arn:role',
		}
		const found = (dlq: string) => () => ({
			ScheduleExpression: 'rate(1 day)',
			Target: {
				Arn: 'arn:fn',
				DeadLetterConfig: {
					Arn: dlq,
				},
				Input: '{}',
				RoleArn: 'arn:role',
			},
		})
		const differs = fakeSdk({
			GetSchedule: found('arn:old-dlq'),
		})
		await expect(
			createLocalAwsPort(TARGET, differs.sdk).ensureSchedule(input),
		).resolves.toEqual({
			action: 'updated',
		})
		expect(
			differs.sent.find((call) => call.command === 'UpdateSchedule')?.input,
		).toMatchObject({
			Target: {
				DeadLetterConfig: {
					Arn: 'arn:new-dlq',
				},
			},
		})
		const same = fakeSdk({
			GetSchedule: found('arn:new-dlq'),
		})
		await expect(
			createLocalAwsPort(TARGET, same.sdk).ensureSchedule(input),
		).resolves.toEqual({
			action: 'unchanged',
		})
	})
})

describe('createLocalAwsPort — a docker service name connects to the address checked at start', () => {
	it('gives every client a request handler pinned to the resolved addresses', () => {
		const { clients, sdk } = fakeSdk({})
		createLocalAwsPort(
			{
				addresses: [
					{
						address: '172.18.0.5',
						family: 4,
					},
				],
				endpoint: 'http://floci:4566',
				region: 'us-east-1',
			},
			sdk,
		)
		expect(clients).toHaveLength(9)
		for (const client of clients) {
			const handler = client.requestHandler as {
				httpAgent: {
					options: {
						lookup: unknown
					}
				}
			}
			expect(typeof handler.httpAgent.options.lookup).toBe('function')
		}
	})

	it('adds no request handler for a loopback literal — no DNS to pin', () => {
		const { clients, sdk } = fakeSdk({})
		createLocalAwsPort(TARGET, sdk)
		for (const client of clients) {
			expect(client.requestHandler).toBeUndefined()
		}
	})
})

describe('createLocalAwsPort — the idempotency table', () => {
	const input = {
		name: 'local-acme-idempotency-table',
		owner: 'local-acme',
		partitionKey: 'pk',
		ttlAttribute: 'expires_at',
	}
	const arn =
		'arn:aws:dynamodb:us-east-1:000000000000:table/local-acme-idempotency-table'

	it('creates it on demand, tagged, waits until ACTIVE and turns TTL on', async () => {
		let described = 0
		const { sdk, sent } = fakeSdk({
			CreateTable: () => ({
				TableDescription: {
					TableArn: arn,
					TableStatus: 'CREATING',
				},
			}),
			DescribeTable: () => {
				described += 1
				return described === 1
					? named('ResourceNotFoundException')
					: {
							Table: {
								KeySchema: [
									{
										AttributeName: 'pk',
										KeyType: 'HASH',
									},
								],
								TableArn: arn,
								TableStatus: 'ACTIVE',
							},
						}
			},
			DescribeTimeToLive: () => ({
				TimeToLiveDescription: {
					TimeToLiveStatus: 'DISABLED',
				},
			}),
		})
		const port = createLocalAwsPort(TARGET, sdk, {
			pollMilliseconds: 0,
		})

		await expect(port.ensureTable(input)).resolves.toEqual({
			action: 'created',
			arn,
		})
		expect(sent.map((item) => item.command)).toEqual([
			'DescribeTable',
			'CreateTable',
			'DescribeTable',
			'DescribeTimeToLive',
			'UpdateTimeToLive',
		])
		expect(sent[1].input).toEqual({
			AttributeDefinitions: [
				{
					AttributeName: 'pk',
					AttributeType: 'S',
				},
			],
			BillingMode: 'PAY_PER_REQUEST',
			KeySchema: [
				{
					AttributeName: 'pk',
					KeyType: 'HASH',
				},
			],
			TableName: 'local-acme-idempotency-table',
			Tags: [
				{
					Key: 'turystack:local',
					Value: 'local-acme',
				},
			],
		})
		expect(sent[4].input).toEqual({
			TableName: 'local-acme-idempotency-table',
			TimeToLiveSpecification: {
				AttributeName: 'expires_at',
				Enabled: true,
			},
		})
	})

	const existing = (
		tags: {
			Key: string
			Value: string
		}[],
	) =>
		fakeSdk({
			DescribeTable: () => ({
				Table: {
					KeySchema: [
						{
							AttributeName: 'pk',
							KeyType: 'HASH',
						},
					],
					TableArn: arn,
					TableStatus: 'ACTIVE',
				},
			}),
			DescribeTimeToLive: () => ({
				TimeToLiveDescription: {
					AttributeName: 'expires_at',
					TimeToLiveStatus: 'ENABLED',
				},
			}),
			ListTagsOfResource: () => ({
				Tags: tags,
			}),
		})

	it('leaves its own table unchanged on a second run, deleting nothing', async () => {
		const { sdk, sent } = existing([
			{
				Key: 'turystack:local',
				Value: 'local-acme',
			},
		])
		await expect(
			createLocalAwsPort(TARGET, sdk).ensureTable(input),
		).resolves.toEqual({
			action: 'unchanged',
			arn,
		})
		expect(sent.map((item) => item.command)).toEqual([
			'DescribeTable',
			'ListTagsOfResource',
			'DescribeTimeToLive',
		])
	})

	it('refuses a table another project tagged, and one keyed otherwise', async () => {
		const { sdk } = existing([
			{
				Key: 'turystack:local',
				Value: 'local-other',
			},
		])
		await expect(
			createLocalAwsPort(TARGET, sdk).ensureTable(input),
		).rejects.toThrow(/another project's table/)
		await expect(
			createLocalAwsPort(TARGET, sdk).ensureTable({
				...input,
				partitionKey: 'id',
			}),
		).rejects.toThrow(/another key than id/)
	})
})

describe('createLocalAwsPort — a secret of the functions', () => {
	const NAME = '/local/acme/DATABASE_URL'

	it.each([
		[
			'creates a missing one',
			[],
			'created',
			1,
		],
		[
			'updates one whose value changed',
			[
				{
					Type: 'SecureString',
					Value: 'old',
					Version: 4,
				},
			],
			'updated',
			5,
		],
		[
			'leaves the same value alone',
			[
				{
					Type: 'SecureString',
					Value: 'new',
					Version: 4,
				},
			],
			'unchanged',
			4,
		],
	])('%s', async (_title, Parameters, action, version) => {
		const { sdk, sent } = fakeSdk({
			GetParameters: () => ({
				Parameters,
			}),
			PutParameter: () => ({
				Version: version,
			}),
		})
		const port = createLocalAwsPort(TARGET, sdk)

		expect(await port.ensureParameter(NAME, 'new')).toEqual({
			action,
			version,
		})
		expect(
			sent
				.filter(({ command }) => command === 'PutParameter')
				.map(({ input }) => input),
		).toEqual(
			action === 'unchanged'
				? []
				: [
						{
							Name: NAME,
							Overwrite: true,
							Type: 'SecureString',
							Value: 'new',
						},
					],
		)
	})
})

describe('loadLocalSdk', () => {
	it('names every SDK client the workers app lacks, and how to add them', async () => {
		const app = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-sdk-'))
		writeFileSync(path.join(app, 'package.json'), '{"name":"app"}')
		try {
			await expect(loadLocalSdk(app)).rejects.toMatchObject({
				details: Object.values(LOCAL_SDK_PACKAGES),
				message: expect.stringMatching(
					/pnpm add -D @aws-sdk\/client-dynamodb @aws-sdk\/client-eventbridge/,
				),
			})
		} finally {
			rmSync(app, {
				force: true,
				recursive: true,
			})
		}
	})
})

describe('createLocalAwsPort — a resource already there', () => {
	const port = (
		answers: Parameters<typeof fakeSdk>[0],
	): ReturnType<typeof fakeSdk> & {
		commands: () => string[]
		local: ReturnType<typeof createLocalAwsPort>
	} => {
		const fake = fakeSdk(answers)

		return {
			...fake,
			commands: () => fake.sent.map((item) => item.command),
			local: createLocalAwsPort(TARGET, fake.sdk, {
				pollMilliseconds: 0,
			}),
		}
	}

	it('says which SDK package lacks a command, instead of failing on undefined', async () => {
		const { sdk } = fakeSdk({})
		const local = createLocalAwsPort(TARGET, {
			...sdk,
			sts: {
				STSClient: sdk.sts.STSClient,
			},
		})

		await expect(local.identity()).rejects.toThrow(
			'@aws-sdk/client-sts has no GetCallerIdentityCommand',
		)
	})

	it('reads who the emulator says it is', async () => {
		const { local } = port({
			GetCallerIdentity: () => ({
				Account: '000000000000',
				Arn: 'arn:aws:iam::000000000000:root',
			}),
		})

		await expect(local.identity()).resolves.toEqual({
			account: '000000000000',
			arn: 'arn:aws:iam::000000000000:root',
		})
	})

	it('trusts the services of the plan on a role it creates and on one it finds', async () => {
		const missing = port({
			CreateRole: () => ({
				Role: {
					Arn: 'arn:role',
				},
			}),
			GetRole: () => named('NoSuchEntityException'),
		})
		const present = port({
			GetRole: () => ({
				Role: {
					Arn: 'arn:role',
				},
			}),
		})

		await expect(
			missing.local.ensureRole('local-acme-role', [
				'lambda.amazonaws.com',
			]),
		).resolves.toEqual({
			action: 'created',
			arn: 'arn:role',
		})
		await expect(
			present.local.ensureRole('local-acme-role', [
				'lambda.amazonaws.com',
			]),
		).resolves.toEqual({
			action: 'unchanged',
			arn: 'arn:role',
		})

		for (const document of [
			missing.sent.at(-1)?.input.AssumeRolePolicyDocument,
			present.sent.at(-1)?.input.PolicyDocument,
		]) {
			expect(JSON.parse(String(document)).Statement[0].Principal).toEqual({
				Service: [
					'lambda.amazonaws.com',
				],
			})
		}
	})

	it('waits for a busy function before swapping its code, and leaves the same code alone', async () => {
		const zip = new Uint8Array([
			7,
		])
		const states = [
			{
				State: 'Pending',
			},
			{
				LastUpdateStatus: 'InProgress',
				State: 'Active',
			},
			{
				CodeSha256: 'old',
				State: 'Active',
			},
		]
		const busy = port({
			GetFunctionConfiguration: () =>
				states.length > 1 ? states.shift() : states[0],
		})

		await expect(busy.local.updateCode('fn', zip)).resolves.toEqual({
			action: 'updated',
		})
		expect(busy.commands()).toEqual([
			'GetFunctionConfiguration',
			'GetFunctionConfiguration',
			'GetFunctionConfiguration',
			'UpdateFunctionCode',
			'GetFunctionConfiguration',
		])

		const same = port({
			GetFunctionConfiguration: () => ({
				CodeSha256: codeSha256(zip),
			}),
		})

		await expect(same.local.updateCode('fn', zip)).resolves.toEqual({
			action: 'unchanged',
		})
		expect(same.commands()).toEqual([
			'GetFunctionConfiguration',
		])
	})

	it('gives up on a function that never settles', async () => {
		const { local } = port({
			GetFunctionConfiguration: () => ({
				State: 'Pending',
			}),
		})

		await expect(local.updateCode('fn', new Uint8Array())).rejects.toThrow(
			'fn did not settle',
		)
	})

	it('updates a function Lambda reports with no architecture and no environment', async () => {
		const { commands, local } = port({
			GetFunction: () => ({
				Configuration: {
					CodeSha256: codeSha256(FUNCTION.zip),
					FunctionArn: 'arn:fn',
				},
			}),
			GetFunctionEventInvokeConfig: () => named('ResourceNotFoundException'),
		})

		await expect(local.ensureFunction(FUNCTION)).resolves.toEqual({
			action: 'updated',
			arn: 'arn:fn',
		})
		expect(commands()).toEqual(
			expect.arrayContaining([
				'UpdateFunctionCode',
				'UpdateFunctionConfiguration',
			]),
		)
	})

	it('rethrows a log group or a permission AWS refuses for another reason', async () => {
		await expect(
			port({
				CreateLogGroup: () => named('AccessDeniedException'),
			}).local.ensureLogGroup('/aws/lambda/fn', 'local-acme'),
		).rejects.toThrow('AccessDeniedException')
		await expect(
			port({
				AddPermission: () => named('AccessDeniedException'),
				PutRule: () => ({
					RuleArn: 'arn:rule',
				}),
			}).local.ensureRule(RULE),
		).rejects.toThrow('AccessDeniedException')
	})

	it('leaves an enabled rule with its pattern and target alone, and updates a disabled one', async () => {
		const describing = (state: string) =>
			port({
				DescribeRule: () => ({
					Arn: 'arn:rule',
					EventPattern: '{ "detail-type": ["a"] }',
					State: state,
				}),
				ListTargetsByRule: () => ({
					Targets: [
						{
							Arn: 'arn:q',
							Id: 'queue',
						},
					],
				}),
				PutRule: () => ({
					RuleArn: 'arn:rule',
				}),
			})
		const input = {
			...RULE,
			target: {
				arn: 'arn:q',
				id: 'queue',
				isFunction: false,
			},
		}
		const enabled = describing('ENABLED')

		await expect(enabled.local.ensureRule(input)).resolves.toEqual({
			action: 'unchanged',
			arn: 'arn:rule',
		})
		expect(enabled.commands()).not.toContain('PutTargets')
		expect(enabled.commands()).not.toContain('AddPermission')
		await expect(
			describing('DISABLED').local.ensureRule(input),
		).resolves.toMatchObject({
			action: 'updated',
		})
	})

	it('keeps a mapping that matches, and clears a concurrency limit the plan dropped', async () => {
		const mapping = (existing: Record<string, unknown>) =>
			port({
				ListEventSourceMappings: () => ({
					EventSourceMappings: [
						{
							BatchSize: 10,
							UUID: 'u-1',
							...existing,
						},
					],
				}),
			})
		const input = {
			batchSize: 10,
			function: 'fn',
			queueArn: 'arn:q',
		}

		await expect(mapping({}).local.ensureMapping(input)).resolves.toEqual({
			action: 'unchanged',
			state: 'Enabled',
		})

		const limited = mapping({
			ScalingConfig: {
				MaximumConcurrency: 5,
			},
		})

		await expect(limited.local.ensureMapping(input)).resolves.toEqual({
			action: 'updated',
			state: 'Updating',
		})
		expect(limited.sent.at(-1)?.input).toMatchObject({
			ScalingConfig: {},
			UUID: 'u-1',
		})
		await expect(port({}).local.ensureMapping(input)).resolves.toEqual({
			action: 'created',
			state: 'Creating',
		})
	})

	it('updates a queue whose policy the emulator holds unreadable, and refuses one with no ARN', async () => {
		const { local, sent } = port({
			GetQueueAttributes: (input) =>
				(input.AttributeNames as string[])[0] === 'QueueArn'
					? {
							Attributes: {
								QueueArn: 'arn:q',
							},
						}
					: {
							Attributes: {
								Policy: '{broken',
							},
						},
			GetQueueUrl: () => ({
				QueueUrl: 'http://127.0.0.1:4566/000000000000/q',
			}),
		})
		const queue = {
			attributes: {},
			name: 'q',
			owner: 'local-acme',
			sender: 'arn:rule',
		}

		await expect(local.ensureQueue(queue)).resolves.toMatchObject({
			action: 'updated',
		})
		expect(
			Object.keys(
				sent.find((item) => item.command === 'SetQueueAttributes')?.input
					.Attributes as object,
			),
		).toEqual([
			'Policy',
		])
		await expect(
			port({
				GetQueueUrl: () => ({
					QueueUrl: 'http://127.0.0.1:4566/000000000000/q',
				}),
			}).local.ensureQueue(queue),
		).rejects.toThrow('q: the emulator returned no QueueArn')
	})

	it('waits for a new table to be ACTIVE, and gives up on one that never is', async () => {
		const table = {
			name: 'local-acme-idempotency',
			owner: 'local-acme',
			partitionKey: 'id',
			ttlAttribute: 'expiration',
		}
		const creating = {
			TableArn: 'arn:table',
			TableStatus: 'CREATING',
		}
		const descriptions: unknown[] = [
			named('ResourceNotFoundException'),
			{},
			{
				Table: {
					...creating,
					TableStatus: 'ACTIVE',
				},
			},
		]

		await expect(
			port({
				CreateTable: () => ({
					TableDescription: creating,
				}),
				DescribeTable: () => descriptions.shift(),
			}).local.ensureTable(table),
		).resolves.toEqual({
			action: 'created',
			arn: 'arn:table',
		})

		let described = 0

		await expect(
			port({
				CreateTable: () => ({
					TableDescription: creating,
				}),
				DescribeTable: () => {
					described += 1

					return described === 1
						? named('ResourceNotFoundException')
						: {
								Table: creating,
							}
				},
			}).local.ensureTable(table),
		).rejects.toThrow('local-acme-idempotency did not become ACTIVE')
	})

	it('claims a table with no owner and turns its expiry on; an owned one still turning on is unchanged', async () => {
		const describing = (tags: unknown[], status: string) =>
			port({
				DescribeTable: () => ({
					Table: {
						KeySchema: [
							{
								AttributeName: 'id',
								KeyType: 'HASH',
							},
						],
						TableArn: 'arn:table',
					},
				}),
				DescribeTimeToLive: () => ({
					TimeToLiveDescription: {
						AttributeName: 'expiration',
						TimeToLiveStatus: status,
					},
				}),
				ListTagsOfResource: () => ({
					Tags: tags,
				}),
			})
		const table = {
			name: 'local-acme-idempotency',
			owner: 'local-acme',
			partitionKey: 'id',
			ttlAttribute: 'expiration',
		}
		const owner = {
			Key: 'turystack:local',
			Value: 'local-acme',
		}
		const unowned = describing([], 'DISABLED')

		await expect(unowned.local.ensureTable(table)).resolves.toMatchObject({
			action: 'updated',
		})
		expect(unowned.commands()).toEqual(
			expect.arrayContaining([
				'TagResource',
				'UpdateTimeToLive',
			]),
		)

		const owned = describing(
			[
				owner,
			],
			'ENABLING',
		)

		await expect(owned.local.ensureTable(table)).resolves.toMatchObject({
			action: 'unchanged',
		})
		expect(owned.commands()).not.toContain('UpdateTimeToLive')
		await expect(
			describing(
				[
					owner,
				],
				'DISABLED',
			).local.ensureTable(table),
		).resolves.toMatchObject({
			action: 'updated',
		})
	})

	it('removes a rule after its targets, a function after its mappings, and a schedule', async () => {
		const { local, sent } = port({
			ListEventSourceMappings: () => ({
				EventSourceMappings: [
					{
						UUID: 'u-1',
					},
				],
			}),
			ListTargetsByRule: () => ({
				Targets: [
					{
						Id: 'queue',
					},
				],
			}),
		})

		await local.removeRule('local-acme-bus', 'rule')
		await local.removeFunction('fn')
		await local.removeSchedule('nightly')

		expect(
			sent.map((item) => [
				item.command,
				item.input,
			]),
		).toEqual([
			[
				'ListTargetsByRule',
				{
					EventBusName: 'local-acme-bus',
					Rule: 'rule',
				},
			],
			[
				'RemoveTargets',
				{
					EventBusName: 'local-acme-bus',
					Ids: [
						'queue',
					],
					Rule: 'rule',
				},
			],
			[
				'DeleteRule',
				{
					EventBusName: 'local-acme-bus',
					Name: 'rule',
				},
			],
			[
				'ListEventSourceMappings',
				{
					FunctionName: 'fn',
				},
			],
			[
				'DeleteEventSourceMapping',
				{
					UUID: 'u-1',
				},
			],
			[
				'DeleteFunction',
				{
					FunctionName: 'fn',
				},
			],
			[
				'DeleteSchedule',
				{
					Name: 'nightly',
				},
			],
		])
	})

	it('removes a rule with no target and a function with no mapping without touching any', async () => {
		const { commands, local } = port({})

		await local.removeRule('local-acme-bus', 'rule')
		await local.removeFunction('fn')

		expect(commands()).toEqual([
			'ListTargetsByRule',
			'DeleteRule',
			'ListEventSourceMappings',
			'DeleteFunction',
		])
	})

	it('follows every page of the inventory, skipping what is gone by the time it is read', async () => {
		const paged =
			(key: string, items: unknown[], token = 'NextToken', given = token) =>
			(input: Record<string, unknown>) =>
				input[given] === undefined
					? {
							[key]: items.slice(0, 1),
							[token]: 'more',
						}
					: {
							[key]: items.slice(1),
						}
		const { local } = port({
			DescribeLogGroups: paged(
				'logGroups',
				[
					{
						logGroupName: '/aws/lambda/local-acme-a',
					},
					{
						logGroupName: '/aws/lambda/local-acme-gone',
					},
				],
				'nextToken',
			),
			GetSchedule: (input) =>
				input.Name === 'local-acme-gone'
					? named('ResourceNotFoundException')
					: {
							Target: {
								RoleArn: 'arn:role',
							},
						},
			ListFunctions: paged(
				'Functions',
				[
					{
						FunctionName: 'local-acme-fn',
						Role: 'arn:role',
					},
					{
						FunctionName: 'other-fn',
					},
				],
				'NextMarker',
				'Marker',
			),
			ListQueues: paged('QueueUrls', [
				'http://127.0.0.1:4566/0/local-acme-q',
				'http://127.0.0.1:4566/0/local-acme-gone',
			]),
			ListQueueTags: (input) =>
				String(input.QueueUrl).endsWith('gone')
					? named('QueueDoesNotExist')
					: {
							Tags: {
								'turystack:local': 'local-acme',
							},
						},
			ListRules: paged('Rules', [
				{
					Name: 'local-acme-a-rule',
				},
				{
					Name: 'local-acme-b-rule',
				},
			]),
			ListSchedules: paged('Schedules', [
				{
					Name: 'local-acme-nightly',
				},
				{
					Name: 'local-acme-gone',
				},
			]),
			ListTagsLogGroup: (input) =>
				String(input.logGroupName).endsWith('gone')
					? named('ResourceNotFoundException')
					: {},
		})

		await expect(
			local.inventory({
				bus: 'local-acme-bus',
				prefix: 'local-acme-',
			}),
		).resolves.toEqual({
			functions: [
				{
					name: 'local-acme-fn',
					role: 'arn:role',
				},
			],
			logGroups: [
				{
					name: '/aws/lambda/local-acme-a',
					owner: undefined,
				},
			],
			queues: [
				{
					name: 'local-acme-q',
					owner: 'local-acme',
				},
			],
			rules: [
				'local-acme-a-rule',
				'local-acme-b-rule',
			],
			schedules: [
				{
					name: 'local-acme-nightly',
					role: 'arn:role',
				},
			],
		})
	})

	it('has an empty inventory on an emulator with nothing', async () => {
		await expect(
			port({}).local.inventory({
				bus: 'local-acme-bus',
				prefix: 'local-acme-',
			}),
		).resolves.toEqual({
			functions: [],
			logGroups: [],
			queues: [],
			rules: [],
			schedules: [],
		})
	})
})
