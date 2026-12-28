import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

import {
	awsResourceName,
	bucketName,
	busName,
	HANDLER_NAME_MAX_LENGTH,
	handlerDomainCode,
	handlerSlug,
	PROJECT_NAME_MAX_LENGTH,
	projectNameProblem,
	RESOURCE_NAME_HASH_LENGTH,
	RESOURCE_NAME_LIMITS,
	type ResourceType,
	readDomainCodes,
	STAGE_NAME_MAX_LENGTH,
	stageNameProblem,
	workersBundleName,
	workersResourceName,
	workersRoleName,
} from '@/infra/infra.names.js'

const worst = {
	project: 'acme-marketplace',
	stage: 'christopher1',
}

describe('awsResourceName', () => {
	it('spells <stage>-<project>-<dom>-<handler>-<type>: the bus, the role, each handler resource', () => {
		expect(busName('dev', 'acme')).toBe('dev-acme-bus')
		expect(workersRoleName('joao', 'acme')).toBe('joao-acme-workers-role')
		expect(bucketName('dev', 'acme', 'files', 'abc123')).toBe(
			'dev-acme-files-abc123-bucket',
		)
		for (const type of [
			'fn',
			'q',
			'dlq',
			'rule',
			'sch',
		] as const) {
			expect(
				workersResourceName('dev', 'acme', 'eml', 'send-email', type),
			).toBe(`dev-acme-eml-send-email-${type}`)
		}
	})

	it('spells the owner’s examples', () => {
		expect(
			workersResourceName(
				'christopher1',
				'bookingshop',
				'bil',
				'expire-checkout-sessions',
				'sch',
			),
		).toBe('christopher1-bookingshop-bil-expire-checkout-sessions-sch')
		expect(
			workersResourceName('prd', 'bookingshop', 'eml', 'send-email', 'fn'),
		).toBe('prd-bookingshop-eml-send-email-fn')
		expect(
			workersResourceName(
				'prd',
				'bookingshop',
				'trl',
				'translate-content',
				'q',
			),
		).toBe('prd-bookingshop-trl-translate-content-q')
	})

	it.each([
		'dlq',
		'fn',
		'q',
		'rule',
		'sch',
	] as const)(
		'fits a %s of a 25-character handler whole at the worst stage and project',
		(type) => {
			const handler = 'a'.repeat(HANDLER_NAME_MAX_LENGTH)

			expect(
				workersResourceName(worst.stage, worst.project, 'bil', handler, type),
			).toBe(`${worst.stage}-${worst.project}-bil-${handler}-${type}`)
		},
	)

	it('abbreviates the worst function name of a longer handler to 64, the prefix and the suffix kept', () => {
		const name = workersResourceName(
			worst.stage,
			worst.project,
			'ntf',
			'notify-organization-members-daily',
			'fn',
		)

		expect(name).toBe(
			'christopher1-acme-marketplace-ntf-notify-organization-me-e86e-fn',
		)
		expect(name).toHaveLength(64)
	})

	it.each(
		Object.entries(RESOURCE_NAME_LIMITS) as [
			ResourceType,
			number,
		][],
	)('keeps every %s name within %i', (type, limit) => {
		for (const length of [
			1,
			limit - 20,
			limit,
			limit + 1,
			limit * 3,
		]) {
			const name = awsResourceName(
				worst.stage,
				worst.project,
				'a'.repeat(Math.max(1, length)),
				type,
			)

			expect(name.length).toBeLessThanOrEqual(limit)
			expect(name.startsWith(`${worst.stage}-${worst.project}-`)).toBe(true)
			expect(name.endsWith(`-${type}`)).toBe(true)
			expect(name).not.toContain('--')
		}
	})

	it('leaves a name exactly at the limit whole, and hashes one character more', () => {
		const prefix = `${worst.stage}-${worst.project}-`
		const room = 64 - prefix.length - '-fn'.length

		expect(
			awsResourceName(worst.stage, worst.project, 'a'.repeat(room), 'fn'),
		).toBe(`${prefix}${'a'.repeat(room)}-fn`)
		expect(
			awsResourceName(worst.stage, worst.project, 'a'.repeat(room + 1), 'fn'),
		).toMatch(
			new RegExp(
				`^${prefix}a{${room - 1 - RESOURCE_NAME_HASH_LENGTH}}-[0-9a-f]{4}-fn$`,
			),
		)
	})

	it('keeps the code and 20 characters of the handler in the worst schedule name', () => {
		const name = workersResourceName(
			worst.stage,
			worst.project,
			'bil',
			'recompute-organization-usage-totals',
			'sch',
		)

		expect(name).toHaveLength(64)
		expect(name.slice(30, 54)).toBe('bil-recompute-organizati')
	})

	it('is deterministic, and two names that differ past the cut stay apart', () => {
		const of = (handler: string) =>
			workersResourceName(worst.stage, worst.project, 'ntf', handler, 'q')
		const names = [
			'notify-organization-members-joined-the-organization-today-x',
			'notify-organization-members-joined-the-organization-today-y',
		].map(of)

		expect(
			of('notify-organization-members-joined-the-organization-today-x'),
		).toBe(names[0])
		expect(names[0].slice(0, -7)).toBe(names[1].slice(0, -7))
		expect(names[0]).not.toBe(names[1])
	})

	it.each([
		[
			'christopher12',
			'acme',
		],
		[
			'joao-g',
			'acme',
		],
		[
			'Joao',
			'acme',
		],
		[
			'production',
			'acme',
		],
		[
			'joao',
			'acme-marketplace1',
		],
		[
			'joao',
			'acme-',
		],
		[
			'joao',
			'acme--x',
		],
	])('refuses stage %j, project %j', (stage, project) => {
		expect(() => awsResourceName(stage, project, 'workers', 'role')).toThrow()
	})

	it('refuses a middle outside lowercase letters, digits and -', () => {
		expect(() => awsResourceName('dev', 'acme', 'SendEmail', 'fn')).toThrow(
			'must be lowercase letters, digits and -',
		)
	})

	it('refuses a handler not in kebab-case and a code not of three letters', () => {
		expect(() =>
			workersResourceName('dev', 'acme', 'eml', 'SendEmail', 'fn'),
		).toThrow('must be kebab-case')
		expect(() =>
			workersResourceName('dev', 'acme', 'email', 'send-email', 'fn'),
		).toThrow('must be three lowercase letters')
	})

	it('caps the stage at 12 and the project at 16', () => {
		expect(STAGE_NAME_MAX_LENGTH).toBe(12)
		expect(PROJECT_NAME_MAX_LENGTH).toBe(16)
		expect(stageNameProblem('christopher1')).toBeUndefined()
		expect(stageNameProblem('christopher12')).toMatch(/at most 12/)
		expect(projectNameProblem('acme-marketplace')).toBeUndefined()
		expect(projectNameProblem('acme-marketplace1')).toMatch(/at most 16/)
	})
})

describe('handlerSlug', () => {
	it.each([
		[
			'SendWelcomeEmailHandler',
			'send-welcome-email',
		],
		[
			'NotifyOrder',
			'notify-order',
		],
		[
			'IndexOrderHandler',
			'index-order',
		],
		[
			'SyncHTTPCache',
			'sync-http-cache',
		],
		[
			'Retry2Handler',
			'retry2',
		],
		[
			'send_email',
			'send-email',
		],
		[
			'Handler',
			'handler',
		],
	])('%s → %s', (className, slug) => {
		expect(handlerSlug(className)).toBe(slug)
	})
})

describe('workersBundleName', () => {
	it('is <dom>-<handler>: the bundle <dom>-<handler>.mjs, handler <dom>-<handler>.handler', () => {
		const name = workersBundleName('bil', 'expire-checkout-sessions')

		expect(name).toBe('bil-expire-checkout-sessions')
		expect(`${name}.mjs`.split('.')[0]).toBe(name)
		expect(`${name}.handler`.split('.')[0]).toBe(name)
	})

	it('is the middle of every resource name of the handler', () => {
		expect(workersResourceName('dev', 'acme', 'eml', 'send-email', 'dlq')).toBe(
			`dev-acme-${workersBundleName('eml', 'send-email')}-dlq`,
		)
	})
})

describe('handlerDomainCode', () => {
	const codes = {
		billing: 'bil',
		'billing-catalog': 'cat',
	}

	it.each([
		[
			'src/domains/billing/expire-checkout-sessions.handler.ts',
			'bil',
		],
		[
			'dist/domains/billing-catalog/archive-products.handler.js',
			'cat',
		],
		[
			'apps/workers/src/domains/billing/x.handler.ts',
			'bil',
		],
		[
			'dist/notifications/send-notification.handler.js',
			'ntf',
		],
		[
			'src/database-translation/translate-content.handler.ts',
			'trl',
		],
		[
			'dist/domains/spot/check-wind.handler.js',
			undefined,
		],
		[
			'dist/check-wind.handler.js',
			undefined,
		],
		[
			'dist/domains/billing.handler.js',
			undefined,
		],
	])('%s → %s', (file, code) => {
		expect(handlerDomainCode(file, codes)).toBe(code)
	})

	it('reads a Windows path too', () => {
		expect(
			handlerDomainCode('dist\\domains\\billing\\x.handler.js', codes),
		).toBe('bil')
	})
})

describe('readDomainCodes', () => {
	function rootWith(manifest: unknown) {
		const root = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-codes-'))
		if (manifest !== undefined) {
			writeFileSync(path.join(root, 'package.json'), JSON.stringify(manifest))
		}
		return root
	}

	function read(manifest: unknown) {
		const root = rootWith(manifest)
		try {
			return readDomainCodes(root)
		} finally {
			rmSync(root, {
				force: true,
				recursive: true,
			})
		}
	}

	it('reads turystack.domainCodes of the root package.json', () => {
		expect(
			read({
				turystack: {
					domainCodes: {
						billing: 'bil',
						iam: 'iam',
					},
				},
			}),
		).toEqual({
			billing: 'bil',
			iam: 'iam',
		})
	})

	it('is empty without a package.json or without the key', () => {
		expect(read(undefined)).toEqual({})
		expect(
			read({
				name: 'x',
			}),
		).toEqual({})
	})

	it.each([
		[
			'a list',
			[
				'bil',
			],
			'must map each domain',
		],
		[
			'a code of four letters',
			{
				billing: 'bill',
			},
			'billing must be three lowercase letters',
		],
		[
			'an uppercase code',
			{
				billing: 'BIL',
			},
			'billing must be three lowercase letters',
		],
		[
			'two domains of one code',
			{
				billing: 'bil',
				'billing-catalog': 'bil',
			},
			'gives "bil" to billing and billing-catalog',
		],
		[
			'a library consumer’s code',
			{
				alerts: 'ntf',
			},
			'gives "ntf" to the library consumer notifications/ and alerts',
		],
	])('refuses %s', (_, domainCodes, message) => {
		expect(() =>
			read({
				turystack: {
					domainCodes,
				},
			}),
		).toThrow(message)
	})
})
