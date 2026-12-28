import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import {
	clearArchitecture,
	describeArchitecture,
	describeEventsArchitecture,
	describeHandlersArchitecture,
} from '@/infra/infra.architecture.js'
import {
	Handler,
	type HandlerConstructor,
	handlerFileRegistry,
	handlerMetadataRegistry,
	handlerRegistry,
	infraRegistry,
} from '@/workers/workers.decorator.js'

/** Takes a fixture handler out of the process-wide registries. */
function forget(...classes: unknown[]) {
	for (const ctor of classes as HandlerConstructor[]) {
		handlerRegistry.delete(ctor)
		handlerMetadataRegistry.delete(ctor)
		handlerFileRegistry.delete(ctor)
	}
}

function writeFile(file: string, text: string) {
	mkdirSync(path.dirname(file), {
		recursive: true,
	})
	writeFileSync(file, text)
}

describe('describeEventsArchitecture', () => {
	afterEach(() => clearArchitecture())

	it('records every defineEvent by name, on globalThis, and lists its consumers', () => {
		const Created = defineEvent(
			'order.created',
			z.object({
				identifier: z.string(),
			}),
		)
		defineEvent('order.cancelled', z.object({}))

		@Handler('eventbridge-sqs', {
			event: Created,
		})
		class ReserveStockHandler {
			async execute() {}
		}
		@Handler('eventbridge', {
			allEvents: true,
		})
		class AuditEverythingHandler {
			async execute() {}
		}

		try {
			const registry = (globalThis as Record<symbol, unknown>)[
				Symbol.for('@turystack/nestjs-events:architecture')
			] as {
				events: Map<string, unknown>
			}
			expect([
				...registry.events.keys(),
			]).toEqual(
				expect.arrayContaining([
					'order.created',
					'order.cancelled',
				]),
			)

			const [section] = describeEventsArchitecture()
			expect(section).toEqual({
				items: [
					{
						consumers: [],
						id: 'order.cancelled',
					},
					{
						consumers: [
							'ReserveStockHandler',
						],
						id: 'order.created',
					},
				],
				meta: {
					allEventsHandlers: [
						'AuditEverythingHandler',
					],
				},
				section: 'events',
				source: '@turystack/nestjs-events',
				version: 1,
			})
			expect(JSON.parse(JSON.stringify(section))).toEqual(section)
		} finally {
			forget(ReserveStockHandler, AuditEverythingHandler)
		}
	})

	it('a redefined name is one entry, and no event is no section', () => {
		expect(describeEventsArchitecture()).toEqual([])
		defineEvent('a.b', z.object({}))
		defineEvent('a.b', z.object({}))
		expect(describeEventsArchitecture()[0].items).toEqual([
			{
				consumers: [],
				id: 'a.b',
			},
		])
	})
})

describe('describeHandlersArchitecture', () => {
	let root: string
	const infraBefore = infraRegistry.length

	beforeAll(() => {
		root = mkdtempSync(path.join(tmpdir(), 'describe-handlers-'))
		writeFile(
			path.join(root, 'package.json'),
			JSON.stringify({
				turystack: {
					domainCodes: {
						billing: 'bil',
					},
				},
			}),
		)
		// The workers app resolves the database and its driver: the relay joins.
		const app = path.join(root, 'apps/workers')
		writeFile(path.join(app, 'package.json'), '{"name":"workers"}')
		for (const name of [
			'@turystack/nestjs-database',
			'pg',
		]) {
			writeFile(
				path.join(app, 'node_modules', name, 'package.json'),
				JSON.stringify({
					main: 'index.js',
					name,
				}),
			)
			writeFile(path.join(app, 'node_modules', name, 'index.js'), '')
		}
		writeFile(
			path.join(
				app,
				'node_modules/@turystack/nestjs-events/dist/event-outbox/relay-event-outbox.handler.js',
			),
			'',
		)
	})

	afterAll(() => {
		infraRegistry.splice(infraBefore)
		rmSync(root, {
			force: true,
			recursive: true,
		})
	})

	it('is no section when the process imported no handler', () => {
		expect(describeHandlersArchitecture()).toEqual([])
	})

	it('records the file that declared the class', () => {
		@Handler('schedule', undefined, {
			trigger: {
				schedule: 'rate(1 hour)',
			},
		})
		class SomeScheduleHandler {
			async execute() {}
		}
		try {
			expect(
				handlerFileRegistry.get(
					SomeScheduleHandler as unknown as HandlerConstructor,
				),
			).toMatch(/infra\.describe\.test\.ts$/)
		} finally {
			forget(SomeScheduleHandler)
		}
	})

	it('plans the imported handlers as workersArchitecture does, with the relay, sorted, as JSON', () => {
		infraRegistry.push({
			bucket: 'files',
			project: 'bookingshop',
		})
		const Requested = defineEvent(
			'turystack.notification.requested',
			z.object({}),
		)

		@Handler(
			'eventbridge-sqs',
			{
				event: Requested,
			},
			{
				queue: {
					maxReceive: 4,
				},
			},
		)
		class SendNotificationHandler {
			async execute() {}
		}
		@Handler('schedule', undefined, {
			trigger: {
				schedule: 'cron(0 3 * * ? *)',
				timezone: 'America/Sao_Paulo',
			},
		})
		class ExpireSessionsHandler {
			async execute() {}
		}
		@Handler('s3', undefined, {
			trigger: {
				events: [
					'Object Created',
				],
				path: 'uploads/',
			},
		})
		class ScanUploadHandler {
			async execute() {}
		}

		const app = path.join(root, 'apps/workers')
		handlerFileRegistry.set(
			SendNotificationHandler as unknown as HandlerConstructor,
			path.join(app, 'src/notifications/send-notification.handler.ts'),
		)
		handlerFileRegistry.set(
			ExpireSessionsHandler as unknown as HandlerConstructor,
			path.join(root, 'domains/billing/src/expire-sessions.handler.ts'),
		)
		handlerFileRegistry.set(
			ScanUploadHandler as unknown as HandlerConstructor,
			path.join(root, 'domains/billing/src/scan-upload.handler.ts'),
		)

		try {
			process.env.ARCHITECTURE_PROBE_SECRET = 'segredo-xyz'
			const sections = describeArchitecture({
				appDir: app,
				root,
			})
			const handlers = sections.find(
				(section) => section.section === 'handlers',
			)
			expect(handlers?.items.map((item) => item.id)).toEqual([
				'ExpireSessionsHandler',
				'RelayEventOutboxHandler',
				'ScanUploadHandler',
				'SendNotificationHandler',
			])
			// What acme's workers.json (workersArchitecture, from dist/) says.
			expect(
				handlers?.items.find((item) => item.id === 'SendNotificationHandler'),
			).toEqual({
				delivery: {
					batchSize: 10,
					maxReceive: 4,
					type: 'queue',
					visibilityTimeoutSeconds: 540,
				},
				domain: 'ntf',
				function: {
					architecture: 'arm64',
					memoryMegabytes: 512,
					timeoutSeconds: 90,
				},
				id: 'SendNotificationHandler',
				kind: 'eventbridge-sqs',
				name: 'ntf-send-notification',
				names: Object.fromEntries(
					[
						'local',
						'dev',
						'prd',
					].map((stage) => [
						stage,
						{
							dlq: `${stage}-bookingshop-ntf-send-notification-dlq`,
							function: `${stage}-bookingshop-ntf-send-notification-fn`,
							logGroup: `/aws/lambda/${stage}-bookingshop-ntf-send-notification-fn`,
							queue: `${stage}-bookingshop-ntf-send-notification-q`,
							rule: `${stage}-bookingshop-ntf-send-notification-rule`,
						},
					]),
				),
				slug: 'send-notification',
				trigger: {
					detailTypes: [
						'turystack.notification.requested',
					],
					type: 'event',
				},
			})
			expect(
				handlers?.items.find((item) => item.id === 'RelayEventOutboxHandler'),
			).toMatchObject({
				delivery: {
					retries: 2,
					type: 'async',
				},
				domain: 'obx',
				function: {
					timeoutSeconds: 60,
				},
				kind: 'schedule',
				trigger: {
					expression: 'rate(1 minute)',
					type: 'schedule',
				},
			})
			expect(
				handlers?.items.find((item) => item.id === 'ExpireSessionsHandler'),
			).toMatchObject({
				domain: 'bil',
				trigger: {
					expression: 'cron(0 3 * * ? *)',
					timezone: 'America/Sao_Paulo',
					type: 'schedule',
				},
			})
			expect(
				handlers?.items.find((item) => item.id === 'ScanUploadHandler'),
			).toMatchObject({
				delivery: {
					type: 'queue',
				},
				trigger: {
					path: 'uploads/',
					type: 's3',
				},
			})
			expect(handlers?.meta).toEqual({
				bucket: 'files',
				bus: {
					dev: 'dev-bookingshop-bus',
					local: 'local-bookingshop-bus',
					prd: 'prd-bookingshop-bus',
				},
				project: 'bookingshop',
				stages: [
					'local',
					'dev',
					'prd',
				],
				tables: [],
			})
			expect(
				sections.find((section) => section.section === 'events')?.items,
			).toContainEqual({
				consumers: [
					'SendNotificationHandler',
				],
				id: 'turystack.notification.requested',
			})
			const json = JSON.stringify(sections)
			expect(JSON.parse(json)).toEqual(sections)
			expect(json).not.toContain('segredo-xyz')
		} finally {
			delete process.env.ARCHITECTURE_PROBE_SECRET
			forget(SendNotificationHandler, ExpireSessionsHandler, ScanUploadHandler)
			clearArchitecture()
		}
	})
})

describe('./architecture', () => {
	it('keeps the workers architecture and adds the describers', async () => {
		const barrel = (await import('@/infra/infra.architecture.js')) as Record<
			string,
			unknown
		>
		for (const name of [
			'ARCHITECTURE_SCHEMA',
			'architectureOf',
			'workersArchitecture',
			'writeArchitecture',
			'describeArchitecture',
			'describeEventsArchitecture',
			'describeHandlersArchitecture',
			'clearArchitecture',
		]) {
			expect(typeof barrel[name], name).not.toBe('undefined')
		}
	})
})
