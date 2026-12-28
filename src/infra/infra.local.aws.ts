import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { InfraError } from '@/infra/infra.errors.js'
import {
	LOCAL_CREDENTIALS,
	LOCAL_OWNER_TAG,
	type LocalAction,
	type LocalAwsPort,
	type LocalTarget,
} from '@/infra/infra.local.js'
import { emulatorRequestHandler } from '@/publisher/publisher.emulator.js'

/** The SDK clients `local` talks to the emulator with. */
export const LOCAL_SDK_PACKAGES = {
	dynamodb: '@aws-sdk/client-dynamodb',
	eventBridge: '@aws-sdk/client-eventbridge',
	iam: '@aws-sdk/client-iam',
	lambda: '@aws-sdk/client-lambda',
	logs: '@aws-sdk/client-cloudwatch-logs',
	scheduler: '@aws-sdk/client-scheduler',
	sqs: '@aws-sdk/client-sqs',
	ssm: '@aws-sdk/client-ssm',
	sts: '@aws-sdk/client-sts',
} as const

type SdkKey = keyof typeof LOCAL_SDK_PACKAGES

type SdkClient = {
	send: (command: unknown) => Promise<unknown>
}

/** An SDK module as `local` uses it: client and command classes by name. */
export type LocalSdkModule = Record<string, new (input: object) => unknown>

export type LocalSdk = Record<SdkKey, LocalSdkModule>

/**
 * Loads the SDK clients from the workers app — the app that runs `local`
 * installs them (devDependencies), as it installs `sst` for the deploy.
 */
export async function loadLocalSdk(appDir: string): Promise<LocalSdk> {
	const require = createRequire(path.join(appDir, 'package.json'))
	const missing: string[] = []
	const loaded: Partial<LocalSdk> = {}
	for (const [key, name] of Object.entries(LOCAL_SDK_PACKAGES) as [
		SdkKey,
		string,
	][]) {
		let resolved: string
		try {
			resolved = require.resolve(name)
		} catch {
			missing.push(name)
			continue
		}
		loaded[key] = (await import(pathToFileURL(resolved).href)) as LocalSdkModule
	}
	if (missing.length > 0) {
		throw new InfraError(
			`local needs ${missing.length} AWS SDK client(s) in the workers app — pnpm add -D ${missing.join(' ')}`,
			missing,
		)
	}
	return loaded as LocalSdk
}

/** The error name an SDK call failed with. */
function errorName(error: unknown): string {
	return (error as Error | undefined)?.name ?? ''
}

/** Lambda's `CodeSha256`: base64 of the zip's sha256. */
export function codeSha256(zip: Uint8Array): string {
	return createHash('sha256').update(zip).digest('base64')
}

const sleep = (milliseconds: number) =>
	new Promise((resolve) => setTimeout(resolve, milliseconds))

/**
 * The port over the SDK. Every client is built with the target's endpoint,
 * region and the emulator's `test` keys — never the default credential
 * chain, so no profile, SSO cache or instance role is ever read.
 */
export function createLocalAwsPort(
	target: LocalTarget,
	sdk: LocalSdk,
	options: {
		/** Polls a function until an update settles; tests pass 0. */
		pollMilliseconds?: number
	} = {},
): LocalAwsPort {
	const pollMilliseconds = options.pollMilliseconds ?? 500
	// a docker service name connects to the addresses checked at start only
	const requestHandler = emulatorRequestHandler(
		target.endpoint,
		target.addresses,
	)
	const config = {
		credentials: {
			...LOCAL_CREDENTIALS,
		},
		endpoint: target.endpoint,
		region: target.region,
		...(requestHandler && {
			requestHandler,
		}),
	}
	const client = (key: SdkKey, className: string) =>
		new sdk[key][className](config) as SdkClient
	const clients = {
		dynamodb: client('dynamodb', 'DynamoDBClient'),
		eventBridge: client('eventBridge', 'EventBridgeClient'),
		iam: client('iam', 'IAMClient'),
		lambda: client('lambda', 'LambdaClient'),
		logs: client('logs', 'CloudWatchLogsClient'),
		scheduler: client('scheduler', 'SchedulerClient'),
		sqs: client('sqs', 'SQSClient'),
		ssm: client('ssm', 'SSMClient'),
		sts: client('sts', 'STSClient'),
	}
	const send = async <T>(
		key: SdkKey,
		command: string,
		input: object,
	): Promise<T> => {
		const Command = sdk[key][`${command}Command`]
		if (!Command) {
			throw new InfraError(
				`${LOCAL_SDK_PACKAGES[key]} has no ${command}Command`,
			)
		}
		return (await clients[key].send(new Command(input))) as T
	}
	/** The call, or `undefined` when it failed with one of `notFound`. */
	const find = async <T>(
		key: SdkKey,
		command: string,
		input: object,
		notFound: string[],
	): Promise<T | undefined> => {
		try {
			return await send<T>(key, command, input)
		} catch (error) {
			if (notFound.includes(errorName(error))) {
				return undefined
			}
			throw error
		}
	}

	type FunctionConfiguration = {
		CodeSha256?: string
		Environment?: {
			Variables?: Record<string, string>
		}
		Architectures?: string[]
		FunctionArn: string
		Handler?: string
		LastUpdateStatus?: string
		MemorySize?: number
		Role?: string
		Runtime?: string
		State?: string
		Timeout?: number
	}

	/** Waits until the function accepts the next update. */
	const settled = async (name: string) => {
		for (let attempt = 0; attempt < 120; attempt += 1) {
			const current = await send<FunctionConfiguration>(
				'lambda',
				'GetFunctionConfiguration',
				{
					FunctionName: name,
				},
			)
			const isBusy =
				current.State === 'Pending' || current.LastUpdateStatus === 'InProgress'
			if (!isBusy) {
				return current
			}
			await sleep(pollMilliseconds)
		}
		throw new InfraError(`${name} did not settle — check the emulator's logs`)
	}

	const sameEnvironment = (
		left: Record<string, string> | undefined,
		right: Record<string, string>,
	) => JSON.stringify(sortKeys(left ?? {})) === JSON.stringify(sortKeys(right))

	return {
		async ensureBus(name) {
			const found = await find<{
				Arn: string
			}>(
				'eventBridge',
				'DescribeEventBus',
				{
					Name: name,
				},
				[
					'ResourceNotFoundException',
				],
			)
			if (found) {
				return {
					action: 'unchanged',
					arn: found.Arn,
				}
			}
			const created = await send<{
				EventBusArn: string
			}>('eventBridge', 'CreateEventBus', {
				Name: name,
			})
			return {
				action: 'created',
				arn: created.EventBusArn,
			}
		},

		async ensureFunction(input) {
			const configuration = {
				Environment: {
					Variables: input.environment,
				},
				Handler: input.handler,
				MemorySize: input.memoryMegabytes,
				Role: input.role,
				Runtime: input.runtime,
				Timeout: input.timeoutSeconds,
			}
			const found = await find<{
				Configuration: FunctionConfiguration
			}>(
				'lambda',
				'GetFunction',
				{
					FunctionName: input.name,
				},
				[
					'ResourceNotFoundException',
				],
			)
			let arn: string
			let action: LocalAction
			if (!found) {
				const created = await send<FunctionConfiguration>(
					'lambda',
					'CreateFunction',
					{
						...configuration,
						Architectures: [
							input.architecture,
						],
						Code: {
							ZipFile: input.zip,
						},
						FunctionName: input.name,
					},
				)
				arn = created.FunctionArn
				action = 'created'
				await settled(input.name)
			} else {
				const current = found.Configuration
				arn = current.FunctionArn
				// the architecture is the code's (UpdateFunctionCode), the runtime
				// the configuration's; Lambda reports x86_64 when none was given
				const architectureChanged =
					(current.Architectures?.[0] ?? 'x86_64') !== input.architecture
				const codeChanged =
					current.CodeSha256 !== codeSha256(input.zip) || architectureChanged
				const configChanged =
					current.Handler !== input.handler ||
					current.MemorySize !== input.memoryMegabytes ||
					current.Timeout !== input.timeoutSeconds ||
					current.Role !== input.role ||
					current.Runtime !== input.runtime ||
					!sameEnvironment(current.Environment?.Variables, input.environment)
				action = codeChanged || configChanged ? 'updated' : 'unchanged'
				if (codeChanged) {
					await settled(input.name)
					await send('lambda', 'UpdateFunctionCode', {
						Architectures: [
							input.architecture,
						],
						FunctionName: input.name,
						ZipFile: input.zip,
					})
				}
				if (configChanged) {
					await settled(input.name)
					await send('lambda', 'UpdateFunctionConfiguration', {
						...configuration,
						FunctionName: input.name,
					})
				}
				if (action === 'updated') {
					await settled(input.name)
				}
			}
			// the async failure destination: put when it differs, deleted when
			// the plan no longer has one (the function left an async source)
			const invokeConfig = await find<{
				DestinationConfig?: {
					OnFailure?: {
						Destination?: string
					}
				}
				MaximumRetryAttempts?: number
			}>(
				'lambda',
				'GetFunctionEventInvokeConfig',
				{
					FunctionName: input.name,
				},
				[
					'ResourceNotFoundException',
				],
			)
			if (input.asyncFailure) {
				const sameFailure =
					invokeConfig?.DestinationConfig?.OnFailure?.Destination ===
						input.asyncFailure.destination &&
					invokeConfig.MaximumRetryAttempts === input.asyncFailure.retries
				if (!sameFailure) {
					await send('lambda', 'PutFunctionEventInvokeConfig', {
						DestinationConfig: {
							OnFailure: {
								Destination: input.asyncFailure.destination,
							},
						},
						FunctionName: input.name,
						MaximumRetryAttempts: input.asyncFailure.retries,
					})
					if (action === 'unchanged') {
						action = 'updated'
					}
				}
			} else if (invokeConfig) {
				await send('lambda', 'DeleteFunctionEventInvokeConfig', {
					FunctionName: input.name,
				})
				if (action === 'unchanged') {
					action = 'updated'
				}
			}
			return {
				action,
				arn,
			}
		},

		async ensureLogGroup(name, owner) {
			try {
				await send('logs', 'CreateLogGroup', {
					logGroupName: name,
					tags: {
						[LOCAL_OWNER_TAG]: owner,
					},
				})
				return {
					action: 'created',
				}
			} catch (error) {
				if (errorName(error) !== 'ResourceAlreadyExistsException') {
					throw error
				}
			}
			const current = await send<{
				tags?: Record<string, string>
			}>('logs', 'ListTagsLogGroup', {
				logGroupName: name,
			})
			if (current.tags?.[LOCAL_OWNER_TAG] === owner) {
				return {
					action: 'unchanged',
				}
			}
			await send('logs', 'TagLogGroup', {
				logGroupName: name,
				tags: {
					[LOCAL_OWNER_TAG]: owner,
				},
			})
			return {
				action: 'updated',
			}
		},

		async ensureMapping(input) {
			const listed = await send<{
				EventSourceMappings?: {
					BatchSize?: number
					MaximumBatchingWindowInSeconds?: number
					ScalingConfig?: {
						MaximumConcurrency?: number
					}
					State?: string
					UUID: string
				}[]
			}>('lambda', 'ListEventSourceMappings', {
				EventSourceArn: input.queueArn,
				FunctionName: input.function,
			})
			const settings = {
				BatchSize: input.batchSize,
				MaximumBatchingWindowInSeconds: input.batchWindowSeconds ?? 0,
				...(input.maxConcurrency !== undefined && {
					ScalingConfig: {
						MaximumConcurrency: input.maxConcurrency,
					},
				}),
			}
			const existing = listed.EventSourceMappings?.[0]
			if (!existing) {
				const created = await send<{
					State?: string
				}>('lambda', 'CreateEventSourceMapping', {
					...settings,
					EventSourceArn: input.queueArn,
					FunctionName: input.function,
					FunctionResponseTypes: [
						'ReportBatchItemFailures',
					],
				})
				return {
					action: 'created',
					state: created.State ?? 'Creating',
				}
			}
			const currentConcurrency = existing.ScalingConfig?.MaximumConcurrency
			const same =
				existing.BatchSize === settings.BatchSize &&
				(existing.MaximumBatchingWindowInSeconds ?? 0) ===
					settings.MaximumBatchingWindowInSeconds &&
				currentConcurrency === input.maxConcurrency
			if (same) {
				return {
					action: 'unchanged',
					state: existing.State ?? 'Enabled',
				}
			}
			// an update without ScalingConfig keeps the old one: a limit the
			// plan dropped is cleared with an empty ScalingConfig
			const clearsConcurrency =
				input.maxConcurrency === undefined && currentConcurrency !== undefined
			const updated = await send<{
				State?: string
			}>('lambda', 'UpdateEventSourceMapping', {
				...settings,
				...(clearsConcurrency && {
					ScalingConfig: {},
				}),
				UUID: existing.UUID,
			})
			return {
				action: 'updated',
				state: updated.State ?? 'Updating',
			}
		},

		async ensureParameter(name, value) {
			const { Parameters: [current] = [] } = await send<{
				Parameters?: {
					Type?: string
					Value?: string
					Version: number
				}[]
			}>('ssm', 'GetParameters', {
				Names: [
					name,
				],
				WithDecryption: true,
			})
			const isCurrent =
				current?.Value === value && current.Type === 'SecureString'
			if (isCurrent) {
				return {
					action: 'unchanged',
					version: current.Version,
				}
			}
			const { Version: version } = await send<{
				Version: number
			}>('ssm', 'PutParameter', {
				Name: name,
				Overwrite: true,
				Type: 'SecureString',
				Value: value,
			})
			return {
				action: current ? 'updated' : 'created',
				version,
			}
		},

		async ensureQueue({ attributes, name, owner, sender }) {
			const policy = sender
				? JSON.stringify({
						Statement: [
							{
								Action: 'sqs:SendMessage',
								Condition: {
									ArnEquals: {
										'aws:SourceArn': sender,
									},
								},
								Effect: 'Allow',
								Principal: {
									Service: 'events.amazonaws.com',
								},
							},
						],
						Version: '2012-10-17',
					})
				: undefined
			const desired: Record<string, string> = {
				...attributes,
				...(policy && {
					Policy: policy,
				}),
			}
			const existing = await find<{
				QueueUrl: string
			}>(
				'sqs',
				'GetQueueUrl',
				{
					QueueName: name,
				},
				[
					'QueueDoesNotExist',
					'AWS.SimpleQueueService.NonExistentQueue',
				],
			)
			let url: string
			let action: LocalAction
			if (existing) {
				url = existing.QueueUrl
				const current = await send<{
					Attributes?: Record<string, string>
				}>('sqs', 'GetQueueAttributes', {
					AttributeNames: [
						'All',
					],
					QueueUrl: url,
				})
				const differs = Object.entries(desired).filter(
					([key, value]) =>
						!sameAttribute(key, current.Attributes?.[key], value),
				)
				const tags = await send<{
					Tags?: Record<string, string>
				}>('sqs', 'ListQueueTags', {
					QueueUrl: url,
				})
				const untagged = tags.Tags?.[LOCAL_OWNER_TAG] !== owner
				action = differs.length > 0 || untagged ? 'updated' : 'unchanged'
				if (differs.length > 0) {
					await send('sqs', 'SetQueueAttributes', {
						Attributes: Object.fromEntries(differs),
						QueueUrl: url,
					})
				}
				if (untagged) {
					await send('sqs', 'TagQueue', {
						QueueUrl: url,
						Tags: {
							[LOCAL_OWNER_TAG]: owner,
						},
					})
				}
			} else {
				const created = await send<{
					QueueUrl: string
				}>('sqs', 'CreateQueue', {
					Attributes: desired,
					QueueName: name,
					tags: {
						[LOCAL_OWNER_TAG]: owner,
					},
				})
				url = created.QueueUrl
				action = 'created'
			}
			const arn = await send<{
				Attributes?: Record<string, string>
			}>('sqs', 'GetQueueAttributes', {
				AttributeNames: [
					'QueueArn',
				],
				QueueUrl: url,
			})
			const queueArn = arn.Attributes?.QueueArn
			if (!queueArn) {
				throw new InfraError(`${name}: the emulator returned no QueueArn`)
			}
			return {
				action,
				arn: queueArn,
				url,
			}
		},

		async ensureRole(name, trustedServices) {
			const trust = JSON.stringify({
				Statement: [
					{
						Action: 'sts:AssumeRole',
						Effect: 'Allow',
						Principal: {
							Service: [
								...trustedServices,
							],
						},
					},
				],
				Version: '2012-10-17',
			})
			const found = await find<{
				Role: {
					Arn: string
				}
			}>(
				'iam',
				'GetRole',
				{
					RoleName: name,
				},
				[
					'NoSuchEntityException',
					'NoSuchEntity',
				],
			)
			if (found) {
				await send('iam', 'UpdateAssumeRolePolicy', {
					PolicyDocument: trust,
					RoleName: name,
				})
				return {
					action: 'unchanged',
					arn: found.Role.Arn,
				}
			}
			const created = await send<{
				Role: {
					Arn: string
				}
			}>('iam', 'CreateRole', {
				AssumeRolePolicyDocument: trust,
				RoleName: name,
			})
			return {
				action: 'created',
				arn: created.Role.Arn,
			}
		},

		async ensureRule({ bus, name, pattern, target }) {
			const found = await find<{
				Arn: string
				EventPattern?: string
				State?: string
			}>(
				'eventBridge',
				'DescribeRule',
				{
					EventBusName: bus,
					Name: name,
				},
				[
					'ResourceNotFoundException',
				],
			)
			const samePattern =
				found?.EventPattern !== undefined &&
				JSON.stringify(JSON.parse(found.EventPattern)) === pattern
			const put = await send<{
				RuleArn: string
			}>('eventBridge', 'PutRule', {
				EventBusName: bus,
				EventPattern: pattern,
				Name: name,
				State: 'ENABLED',
			})
			const targets = await send<{
				Targets?: {
					Arn: string
					Id: string
				}[]
			}>('eventBridge', 'ListTargetsByRule', {
				EventBusName: bus,
				Rule: name,
			})
			const hasTarget = (targets.Targets ?? []).some(
				(existing) => existing.Id === target.id && existing.Arn === target.arn,
			)
			if (!hasTarget) {
				await send('eventBridge', 'PutTargets', {
					EventBusName: bus,
					Rule: name,
					Targets: [
						{
							Arn: target.arn,
							Id: target.id,
						},
					],
				})
			}
			if (target.isFunction) {
				try {
					await send('lambda', 'AddPermission', {
						Action: 'lambda:InvokeFunction',
						FunctionName: target.arn,
						Principal: 'events.amazonaws.com',
						SourceArn: put.RuleArn,
						StatementId: name,
					})
				} catch (error) {
					if (errorName(error) !== 'ResourceConflictException') {
						throw error
					}
				}
			}
			const action: LocalAction = !found
				? 'created'
				: samePattern && hasTarget && found.State === 'ENABLED'
					? 'unchanged'
					: 'updated'
			return {
				action,
				arn: put.RuleArn,
			}
		},

		async ensureSchedule(input) {
			const desired = {
				FlexibleTimeWindow: {
					Mode: 'OFF',
				},
				Name: input.name,
				ScheduleExpression: input.expression,
				...(input.timezone && {
					ScheduleExpressionTimezone: input.timezone,
				}),
				Target: {
					Arn: input.functionArn,
					DeadLetterConfig: {
						Arn: input.dlqArn,
					},
					Input: input.input,
					RetryPolicy: {
						MaximumRetryAttempts: 0,
					},
					RoleArn: input.roleArn,
				},
			}
			const found = await find<{
				ScheduleExpression?: string
				ScheduleExpressionTimezone?: string
				Target?: {
					Arn?: string
					DeadLetterConfig?: {
						Arn?: string
					}
					Input?: string
					RoleArn?: string
				}
			}>(
				'scheduler',
				'GetSchedule',
				{
					Name: input.name,
				},
				[
					'ResourceNotFoundException',
				],
			)
			if (!found) {
				await send('scheduler', 'CreateSchedule', desired)
				return {
					action: 'created',
				}
			}
			const same =
				found.ScheduleExpression === input.expression &&
				(found.ScheduleExpressionTimezone ?? undefined) === input.timezone &&
				found.Target?.Arn === input.functionArn &&
				found.Target?.Input === input.input &&
				found.Target?.RoleArn === input.roleArn &&
				found.Target?.DeadLetterConfig?.Arn === input.dlqArn
			if (same) {
				return {
					action: 'unchanged',
				}
			}
			await send('scheduler', 'UpdateSchedule', desired)
			return {
				action: 'updated',
			}
		},

		async ensureTable({ name, owner, partitionKey, ttlAttribute }) {
			type TableDescription = {
				KeySchema?: {
					AttributeName?: string
					KeyType?: string
				}[]
				TableArn: string
				TableStatus?: string
			}
			const describe = () =>
				find<{
					Table?: TableDescription
				}>(
					'dynamodb',
					'DescribeTable',
					{
						TableName: name,
					},
					[
						'ResourceNotFoundException',
					],
				)
			let action: LocalAction = 'unchanged'
			let table = (await describe())?.Table
			if (table) {
				const key = table.KeySchema ?? []
				const sameKey =
					key.length === 1 &&
					key[0].AttributeName === partitionKey &&
					key[0].KeyType === 'HASH'
				if (!sameKey) {
					throw new InfraError(
						`${name} exists with another key than ${partitionKey} (HASH) — not this project's table, left alone`,
					)
				}
				const tags = await send<{
					Tags?: {
						Key?: string
						Value?: string
					}[]
				}>('dynamodb', 'ListTagsOfResource', {
					ResourceArn: table.TableArn,
				})
				const tag = tags.Tags?.find((item) => item.Key === LOCAL_OWNER_TAG)
				if (tag && tag.Value !== owner) {
					throw new InfraError(
						`${name} is tagged ${LOCAL_OWNER_TAG}=${tag.Value} — another project's table, left alone`,
					)
				}
				if (!tag) {
					await send('dynamodb', 'TagResource', {
						ResourceArn: table.TableArn,
						Tags: [
							{
								Key: LOCAL_OWNER_TAG,
								Value: owner,
							},
						],
					})
					action = 'updated'
				}
			} else {
				const created = await send<{
					TableDescription: TableDescription
				}>('dynamodb', 'CreateTable', {
					AttributeDefinitions: [
						{
							AttributeName: partitionKey,
							AttributeType: 'S',
						},
					],
					BillingMode: 'PAY_PER_REQUEST',
					KeySchema: [
						{
							AttributeName: partitionKey,
							KeyType: 'HASH',
						},
					],
					TableName: name,
					Tags: [
						{
							Key: LOCAL_OWNER_TAG,
							Value: owner,
						},
					],
				})
				table = created.TableDescription
				action = 'created'
				for (
					let attempt = 0;
					attempt < 120 && table?.TableStatus !== 'ACTIVE';
					attempt += 1
				) {
					await sleep(pollMilliseconds)
					table = (await describe())?.Table ?? table
				}
				if (table?.TableStatus !== 'ACTIVE') {
					throw new InfraError(`${name} did not become ACTIVE`)
				}
			}
			const ttl = await send<{
				TimeToLiveDescription?: {
					AttributeName?: string
					TimeToLiveStatus?: string
				}
			}>('dynamodb', 'DescribeTimeToLive', {
				TableName: name,
			})
			const ttlOn =
				ttl.TimeToLiveDescription?.AttributeName === ttlAttribute &&
				(ttl.TimeToLiveDescription.TimeToLiveStatus === 'ENABLED' ||
					ttl.TimeToLiveDescription.TimeToLiveStatus === 'ENABLING')
			if (!ttlOn) {
				await send('dynamodb', 'UpdateTimeToLive', {
					TableName: name,
					TimeToLiveSpecification: {
						AttributeName: ttlAttribute,
						Enabled: true,
					},
				})
				if (action === 'unchanged') {
					action = 'updated'
				}
			}
			return {
				action,
				arn: table.TableArn,
			}
		},
		async identity() {
			const result = await send<{
				Account: string
				Arn: string
			}>('sts', 'GetCallerIdentity', {})
			return {
				account: result.Account,
				arn: result.Arn,
			}
		},

		async inventory({ bus, prefix }) {
			const rules = await pages<{
				Name: string
			}>(async (token) => {
				const page = await send<{
					NextToken?: string
					Rules?: {
						Name: string
					}[]
				}>('eventBridge', 'ListRules', {
					EventBusName: bus,
					NamePrefix: prefix,
					...(token && {
						NextToken: token,
					}),
				})
				return {
					items: page.Rules ?? [],
					next: page.NextToken,
				}
			})
			const functions = await pages<{
				FunctionName: string
				Role?: string
			}>(async (token) => {
				const page = await send<{
					Functions?: {
						FunctionName: string
						Role?: string
					}[]
					NextMarker?: string
				}>('lambda', 'ListFunctions', {
					...(token && {
						Marker: token,
					}),
				})
				return {
					items: page.Functions ?? [],
					next: page.NextMarker,
				}
			})
			const schedules = await pages<{
				Name: string
			}>(async (token) => {
				const page = await send<{
					NextToken?: string
					Schedules?: {
						Name: string
					}[]
				}>('scheduler', 'ListSchedules', {
					GroupName: 'default',
					NamePrefix: prefix,
					...(token && {
						NextToken: token,
					}),
				})
				return {
					items: page.Schedules ?? [],
					next: page.NextToken,
				}
			})
			// ListQueues answers at most 1000 URLs, and a NextToken only when
			// MaxResults is given
			const queues = await pages<string>(async (token) => {
				const page = await send<{
					NextToken?: string
					QueueUrls?: string[]
				}>('sqs', 'ListQueues', {
					MaxResults: 1000,
					QueueNamePrefix: prefix,
					...(token && {
						NextToken: token,
					}),
				})
				return {
					items: page.QueueUrls ?? [],
					next: page.NextToken,
				}
			})
			const logGroups = await pages<{
				logGroupName: string
			}>(async (token) => {
				const page = await send<{
					logGroups?: {
						logGroupName: string
					}[]
					nextToken?: string
				}>('logs', 'DescribeLogGroups', {
					logGroupNamePrefix: `/aws/lambda/${prefix}`,
					...(token && {
						nextToken: token,
					}),
				})
				return {
					items: page.logGroups ?? [],
					next: page.nextToken,
				}
			})
			const scheduleRoles = []
			for (const item of schedules) {
				const found = await find<{
					Target?: {
						RoleArn?: string
					}
				}>(
					'scheduler',
					'GetSchedule',
					{
						GroupName: 'default',
						Name: item.Name,
					},
					[
						'ResourceNotFoundException',
					],
				)
				if (found) {
					scheduleRoles.push({
						name: item.Name,
						role: found.Target?.RoleArn,
					})
				}
			}
			const queueOwners = []
			for (const url of queues) {
				const tags = await find<{
					Tags?: Record<string, string>
				}>(
					'sqs',
					'ListQueueTags',
					{
						QueueUrl: url,
					},
					[
						'QueueDoesNotExist',
						'AWS.SimpleQueueService.NonExistentQueue',
					],
				)
				if (tags) {
					queueOwners.push({
						name: url.split('/').pop() as string,
						owner: tags.Tags?.[LOCAL_OWNER_TAG],
					})
				}
			}
			const logGroupOwners = []
			for (const item of logGroups) {
				const tags = await find<{
					tags?: Record<string, string>
				}>(
					'logs',
					'ListTagsLogGroup',
					{
						logGroupName: item.logGroupName,
					},
					[
						'ResourceNotFoundException',
					],
				)
				if (tags) {
					logGroupOwners.push({
						name: item.logGroupName,
						owner: tags.tags?.[LOCAL_OWNER_TAG],
					})
				}
			}
			return {
				functions: functions
					.filter((item) => item.FunctionName.startsWith(prefix))
					.map((item) => ({
						name: item.FunctionName,
						role: item.Role,
					})),
				logGroups: logGroupOwners,
				queues: queueOwners,
				rules: rules.map((item) => item.Name),
				schedules: scheduleRoles,
			}
		},

		async removeFunction(name) {
			const mappings = await send<{
				EventSourceMappings?: {
					UUID: string
				}[]
			}>('lambda', 'ListEventSourceMappings', {
				FunctionName: name,
			})
			for (const mapping of mappings.EventSourceMappings ?? []) {
				await send('lambda', 'DeleteEventSourceMapping', {
					UUID: mapping.UUID,
				})
			}
			await send('lambda', 'DeleteFunction', {
				FunctionName: name,
			})
		},

		async removeRule(bus, name) {
			const targets = await send<{
				Targets?: {
					Id: string
				}[]
			}>('eventBridge', 'ListTargetsByRule', {
				EventBusName: bus,
				Rule: name,
			})
			const ids = (targets.Targets ?? []).map((target) => target.Id)
			if (ids.length > 0) {
				await send('eventBridge', 'RemoveTargets', {
					EventBusName: bus,
					Ids: ids,
					Rule: name,
				})
			}
			await send('eventBridge', 'DeleteRule', {
				EventBusName: bus,
				Name: name,
			})
		},

		async removeSchedule(name) {
			await send('scheduler', 'DeleteSchedule', {
				Name: name,
			})
		},

		async updateCode(name, zip) {
			const current = await settled(name)
			if (current.CodeSha256 === codeSha256(zip)) {
				return {
					action: 'unchanged',
				}
			}
			await send('lambda', 'UpdateFunctionCode', {
				FunctionName: name,
				ZipFile: zip,
			})
			await settled(name)
			return {
				action: 'updated',
			}
		},
	}
}

/** Every item of a paginated list call. */
async function pages<T>(
	read: (token: string | undefined) => Promise<{
		items: T[]
		next?: string
	}>,
): Promise<T[]> {
	const items: T[] = []
	let token: string | undefined
	for (let page = 0; page < 100; page += 1) {
		const result = await read(token)
		items.push(...result.items)
		token = result.next
		if (!token) {
			break
		}
	}
	return items
}

function sortKeys(value: Record<string, string>) {
	return Object.fromEntries(
		Object.entries(value).sort(([left], [right]) =>
			left < right ? -1 : left > right ? 1 : 0,
		),
	)
}

/** A queue attribute as SQS returns it equals the one asked for (JSON compared parsed). */
function sameAttribute(
	key: string,
	current: string | undefined,
	desired: string,
) {
	if (current === undefined) {
		return false
	}
	const isJson = key === 'RedrivePolicy' || key === 'Policy'
	if (!isJson) {
		return current === desired
	}
	try {
		return (
			JSON.stringify(normalize(JSON.parse(current))) ===
			JSON.stringify(normalize(JSON.parse(desired)))
		)
	} catch {
		return false
	}
}

/** JSON with sorted keys and numbers as strings — SQS echoes `"4"` for `4`. */
function normalize(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(normalize)
	}
	if (value !== null && typeof value === 'object') {
		return Object.fromEntries(
			Object.entries(value as Record<string, unknown>)
				.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
				.map(([key, item]) => [
					key,
					normalize(item),
				]),
		)
	}
	return typeof value === 'number' ? String(value) : value
}
