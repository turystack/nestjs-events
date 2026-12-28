import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { loadSecretRule } from '@/infra/infra.secrets.js'

let app: string

beforeEach(() => {
	app = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-secrets-'))
})

afterEach(() => {
	rmSync(app, {
		force: true,
		recursive: true,
	})
})

describe('loadSecretRule — which keys never reach a function’s configuration', () => {
	it('follows the catalogue, and takes a key outside it as a secret', async () => {
		mkdirSync(path.join(app, 'node_modules', '@turystack'), {
			recursive: true,
		})
		symlinkSync(
			path.resolve(
				import.meta.dirname,
				'../../node_modules/@turystack/nestjs-config',
			),
			path.join(app, 'node_modules', '@turystack', 'nestjs-config'),
		)
		const isSecret = await loadSecretRule(app)

		expect(
			[
				'BACKOFFICE_ORIGIN',
				'DATABASE_URL',
				'EMAIL_FROM',
				'FCM_SERVICE_ACCOUNT',
				'PAYMENT_TOKEN',
				'toString',
			].filter(isSecret),
		).toEqual([
			'DATABASE_URL',
			'FCM_SERVICE_ACCOUNT',
			'PAYMENT_TOKEN',
			'toString',
		])
	})

	it('takes every key as a secret in an app without the catalogue', async () => {
		const isSecret = await loadSecretRule(app)

		expect(isSecret('EMAIL_FROM')).toBe(true)
	})
})
