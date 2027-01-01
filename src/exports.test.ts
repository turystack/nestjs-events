import { describe, expect, expectTypeOf, it, vi } from 'vitest'
import type { z } from 'zod'

import type * as Root from '@/index.js'

import type * as Publisher from '@/publisher/index.js'
import type * as Testing from '@/testing/index.js'
import type * as Workers from '@/workers/index.js'

vi.mock('@aws-sdk/client-eventbridge', () => ({
	EventBridgeClient: class {},
	PutEventsCommand: class {},
}))

/** Runtime export names of a barrel, sorted. */
async function exportsOf(specifier: string): Promise<string[]> {
	const barrel = (await import(/* @vite-ignore */ specifier)) as Record<
		string,
		unknown
	>
	return Object.keys(barrel).sort()
}

describe('package barrels', () => {
	it('the root is the contract only', async () => {
		expect(await exportsOf('@/index.js')).toEqual([
			'ACTOR_FIELD_MAX_LENGTH',
			'ACTOR_KINDS',
			'EVENT_IDENTIFIER_MAX_LENGTH',
			'EVENT_IDENTIFIER_SEPARATOR',
			'EVENT_MAX_BYTES',
			'EventTooLargeError',
			'SYSTEM_ACTOR',
			'actorOfContext',
			'asyncApiDocument',
			'defineEvent',
			'encodePayload',
			'eventIdentifier',
			'eventIdentifierSchema',
			'readEnvelopeActor',
		])
		expectTypeOf<Root.EnvelopeActor>().toHaveProperty('actor_kind')
		expectTypeOf<Root.EventContract>().not.toBeNever()
		expectTypeOf<
			Root.EventPayload<Root.EventContract<'x', z.ZodString>>
		>().toEqualTypeOf<string>()
	})

	it('./publisher exposes the module, the service and the adapter token', async () => {
		expect(await exportsOf('@/publisher/index.js')).toEqual([
			'PUBLISHER_ADAPTER',
			'PublisherModule',
			'PublisherService',
		])
		expectTypeOf<Publisher.PublisherModuleOptions>().toHaveProperty('project')
		expectTypeOf<Publisher.PublisherModuleOptions>().toHaveProperty('source')
		expectTypeOf<Publisher.PublisherAwsOptions>().not.toHaveProperty(
			'eventBridge',
		)
		expectTypeOf<Publisher.OutgoingPublish>().toHaveProperty('name')
		expectTypeOf<Publisher.PublisherAdapter>().toHaveProperty('publish')
	})

	it('./workers exposes the handler API and re-exports PublisherService, nothing internal', async () => {
		const names = await exportsOf('@/workers/index.js')

		expect(names).toEqual([
			'DEDUPLICATION_TIME_TO_LIVE_SECONDS',
			'Handler',
			'IDEMPOTENCY_TABLE_ENV',
			'PublisherService',
			'SERVERLESS_ADAPTER',
			'Serverless',
			'WHERE_SKIPPED_METRIC',
			'WorkersModule',
			'isLiveEnvironment',
		])
		// parsing is internal: Serverless.create resolves it, no app injects it
		expect(names).not.toContain('ServerlessService')
		expectTypeOf<Workers.WorkersModuleOptions>().toHaveProperty('project')
		expectTypeOf<Workers.WorkersModuleOptions>().toHaveProperty('infra')
		expectTypeOf<Workers.WorkersInfraOptions>().toEqualTypeOf<{
			bucket?: string
			role?: boolean
			vpc?: boolean
		}>()
		expectTypeOf<Workers.MultiEventHandlerOptions>().toHaveProperty('events')
		expectTypeOf<Workers.MultiEventHandlerOptions>().toHaveProperty('where')
		expectTypeOf<Workers.EventHandlerOptions>().toHaveProperty('where')
		expectTypeOf<Workers.ReceivedEvent>().toEqualTypeOf<{
			data: unknown
			name: string
		}>()
		// the lowercase names, and their deprecated uppercase spellings
		expectTypeOf<Workers.EventSource>().toEqualTypeOf<
			| 'dynamodb-stream'
			| 'eventbridge'
			| 'eventbridge-sqs'
			| 's3'
			| 'schedule'
			| 'DYNAMODB-STREAM'
			| 'EVENTBRIDGE'
			| 'EVENTBRIDGE-SQS'
			| 'S3'
			| 'SCHEDULE'
		>()
		expectTypeOf<Workers.S3Object>().toHaveProperty('key')
		expectTypeOf<
			Workers.TableChange<{
				id: string
			}>['type']
		>().toEqualTypeOf<'created' | 'deleted' | 'updated'>()
		expectTypeOf<Workers.StreamTable>().toHaveProperty('name')
	})

	it('./outbox exposes the table a project spreads and the relay timings, nothing that boots', async () => {
		expect(await exportsOf('@/outbox/index.js')).toEqual([
			'OUTBOX_BATCH_SIZE',
			'OUTBOX_EVENT_ID_PREFIX',
			'OUTBOX_EVENT_TABLE',
			'OUTBOX_LEASE_SECONDS',
			'OUTBOX_RELAY_SCHEDULE',
			'OUTBOX_RESEND_AFTER_SECONDS',
			'OUTBOX_RETENTION_SECONDS',
			'eventOutboxTables',
		])
		expectTypeOf<Workers.HandlerDeduplication>().toEqualTypeOf<{
			disabled: string
		}>()
	})

	it('./workers re-exports the same PublisherService class as ./publisher', async () => {
		const workers = await import('@/workers/index.js')
		const publisher = await import('@/publisher/index.js')

		expect(workers.PublisherService).toBe(publisher.PublisherService)
	})

	it('./testing exposes the handler invoker and the test publisher, nothing internal', async () => {
		expect(await exportsOf('@/testing/index.js')).toEqual([
			'INVOKER_EVENT_SOURCE',
			'MemoryPublisherAdapter',
			'ProductionInvocationRefusal',
			'PublisherTestingModule',
			'createHandlerInvoker',
			'publishedEvents',
		])
		expectTypeOf<Testing.PublishedEvents>().toHaveProperty('of')
		expectTypeOf<Testing.HandlerInvocation>().toEqualTypeOf<{
			batch_item_failures: Testing.BatchItemFailure[]
			duration_milliseconds: number
			error?: {
				message: string
				type: string
			}
			function_name: string
			result?: unknown
			status: 'failed' | 'succeeded'
		}>()
		expectTypeOf<Testing.InvocationOptions>().toEqualTypeOf<{
			payload?: unknown
			run_id?: string
			scope?: Testing.ScheduleScope
		}>()
		expectTypeOf<Testing.HandlerInvokerOptions>().toHaveProperty('handlers')
		expectTypeOf<Testing.LambdaClientLike>().toHaveProperty('send')
	})

	it('./infra exposes the CLI and its building blocks', async () => {
		expect(await exportsOf('@/infra/index.js')).toEqual([
			'InfraError',
			'createAwsPort',
			'discoverHandlers',
			'planInfra',
			'renderConfig',
			'renderGenerated',
			'runCli',
		])
	})

	it('./names is the naming module the generated stack imports, Nest-free', async () => {
		expect(await exportsOf('@/infra/infra.names.js')).toEqual([
			'DOMAIN_CODES_KEY',
			'DOMAIN_CODE_PATTERN',
			'HANDLER_NAME_MAX_LENGTH',
			'HANDLER_NAME_PATTERN',
			'LIBRARY_DOMAIN_CODES',
			'PROJECT_NAME_MAX_LENGTH',
			'PROJECT_NAME_PATTERN',
			'RESERVED_STAGE_NAMES',
			'RESOURCE_NAME_HASH_LENGTH',
			'RESOURCE_NAME_LIMITS',
			'STAGE_NAME_MAX_LENGTH',
			'STAGE_NAME_PATTERN',
			'awsResourceName',
			'bucketName',
			'busName',
			'handlerDomainCode',
			'handlerNameOf',
			'handlerSlug',
			'idempotencyTableName',
			'projectNameProblem',
			'readDomainCodes',
			'stageNameProblem',
			'workersBundleName',
			'workersResourceName',
			'workersRoleName',
		])
	})
})
