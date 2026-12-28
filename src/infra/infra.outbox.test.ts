import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
	OUTBOX_RELAY_ENTRY,
	outboxRelayHandler,
	outboxRelayProblem,
} from '@/infra/infra.outbox.js'
import { planInfra } from '@/infra/infra.plan.js'
import { renderGenerated } from '@/infra/infra.render.js'

const apps: string[] = []

/** A workers app with the packages it resolves, by name. */
function app(packages: string[]): string {
	const directory = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-outbox-'))
	apps.push(directory)
	writeFileSync(path.join(directory, 'package.json'), '{"name":"workers"}')
	for (const name of packages) {
		const root = path.join(directory, 'node_modules', ...name.split('/'))
		mkdirSync(root, {
			recursive: true,
		})
		writeFileSync(
			path.join(root, 'package.json'),
			JSON.stringify({
				main: 'index.js',
				name,
			}),
		)
		writeFileSync(path.join(root, 'index.js'), '')
	}
	return directory
}

afterEach(() => {
	for (const directory of apps.splice(0)) {
		rmSync(directory, {
			force: true,
			recursive: true,
		})
	}
})

describe('outboxRelayProblem', () => {
	const other = {
		className: 'SendEmailHandler',
		file: 'src/send-email.handler.ts',
	} as Parameters<typeof outboxRelayProblem>[0][number]

	it('refuses a project whose database has no relay to resend its events', () => {
		expect(
			outboxRelayProblem(
				[
					other,
				],
				[
					'DATABASE_URL',
				],
			),
		).toContain('add @turystack/nestjs-database and pg to the workers app')
	})

	it('accepts a project with the relay, or with no database', () => {
		expect(
			outboxRelayProblem(
				[
					other,
					{
						...other,
						className: 'RelayEventOutboxHandler',
					},
				],
				[
					'DATABASE_URL',
				],
			),
		).toBeUndefined()
		expect(
			outboxRelayProblem(
				[
					other,
				],
				[
					'REDIS_URL',
				],
			),
		).toBeUndefined()
	})
})

describe('outboxRelayHandler', () => {
	it('plans no relay for a project without a PostgreSQL driver', () => {
		const directory = app([
			'@turystack/nestjs-database',
			'@turystack/nestjs-events',
		])
		expect(outboxRelayHandler(directory)).toBeUndefined()
	})

	it('plans no relay when the workers app cannot resolve @turystack/nestjs-database', () => {
		const directory = app([
			'@turystack/nestjs-events',
			'pg',
		])
		expect(outboxRelayHandler(directory)).toBeUndefined()
	})

	it('addresses the relay where the workspace hoisted this library', () => {
		const workspace = realpathSync(
			app([
				'@turystack/nestjs-database',
				'@turystack/nestjs-events',
				'pg',
			]),
		)
		const directory = path.join(workspace, 'apps', 'workers')
		mkdirSync(directory, {
			recursive: true,
		})
		writeFileSync(path.join(directory, 'package.json'), '{"name":"workers"}')

		expect(outboxRelayHandler(directory)?.file).toBe(
			`../../node_modules/@turystack/nestjs-events/${OUTBOX_RELAY_ENTRY}`,
		)
	})

	it('plans the library’s relay, once a minute, deduplication off with its reason', () => {
		const directory = app([
			'@turystack/nestjs-database',
			'@turystack/nestjs-events',
			'pg',
		])
		const entry = path.join(
			directory,
			'node_modules/@turystack/nestjs-events',
			OUTBOX_RELAY_ENTRY,
		)
		mkdirSync(path.dirname(entry), {
			recursive: true,
		})
		writeFileSync(entry, '')

		const relay = outboxRelayHandler(directory)

		expect(relay).toEqual({
			className: 'RelayEventOutboxHandler',
			file: 'node_modules/@turystack/nestjs-events/dist/event-outbox/relay-event-outbox.handler.js',
			metadata: {
				deduplication: {
					disabled: expect.stringContaining('lease'),
				},
				infra: {
					function: {
						timeout: '1 minute',
					},
					trigger: {
						schedule: 'rate(1 minute)',
					},
				},
				source: 'schedule',
			},
		})

		const plan = planInfra({
			config: {
				project: 'bookingshop',
			},
			envKeys: [
				'DATABASE_URL',
			],
			handlers: [
				relay!,
			],
		})
		expect(plan.handlers).toEqual([
			expect.objectContaining({
				domain: 'obx',
				function: expect.objectContaining({
					handler:
						'node_modules/@turystack/nestjs-events/dist/event-outbox/relay-event-outbox.handler.handler',
					timeout: '1 minute',
				}),
				id: 'RelayEventOutboxHandler',
				kind: 'schedule',
				schedule: 'rate(1 minute)',
				slug: 'relay-event-outbox',
			}),
		])
		expect(renderGenerated(plan)).toContain(
			"name('obx', 'relay-event-outbox', 'fn')",
		)
	})
})
