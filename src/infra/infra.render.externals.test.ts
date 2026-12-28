import { describe, expect, it } from 'vitest'

import { type InfraPlan, planInfra } from '@/infra/infra.plan.js'
import {
	NEST_OPTIONAL_EXTERNALS,
	renderGenerated,
} from '@/infra/infra.render.js'

const plan: InfraPlan = {
	envKeys: [],
	externals: [
		'nodemailer',
	],
	handlers: [
		{
			domain: 'eml',
			function: {
				architecture: 'arm64',
				handler: 'dist/email/send-email.handler.handler',
				memory: '512 MB',
				timeout: '90 seconds',
			},
			id: 'SendEmailHandler',
			kind: 'eventbridge-sqs',
			pattern: {
				detailType: [
					'turystack.email.requested',
				],
			},
			queue: {
				batchSize: 10,
				maxReceive: 4,
				visibilityTimeout: '540 seconds',
			},
			slug: 'send-email',
		},
	],
	project: 'acme',
	role: false,
	secretKeys: [],
	vpc: false,
}

describe('the deploy keeps a missing optional peer out of every bundle', () => {
	it('renders plan.externals after Nest’s optional packages in each function’s esbuild', () => {
		const generated = renderGenerated(plan)
		const externals = [
			...NEST_OPTIONAL_EXTERNALS,
			'nodemailer',
		]
			.map((name) => `          '${name}',`)
			.join('\n')
		expect(generated).toContain(`        external: [\n${externals}\n        ],`)
	})

	it('renders only Nest’s optional packages when the plan has no externals', () => {
		const { externals: _externals, ...without } = plan
		expect(renderGenerated(without)).not.toContain("'nodemailer'")
	})

	it('plans externals sorted and unique, and leaves the key out when there are none', () => {
		const input = {
			config: {
				project: 'acme',
			},
			envKeys: [],
			handlers: [],
		}
		expect(
			planInfra({
				...input,
				externals: [
					'pg-native',
					'nodemailer',
					'pg-native',
				],
			}).externals,
		).toEqual([
			'nodemailer',
			'pg-native',
		])
		expect(planInfra(input)).not.toHaveProperty('externals')
	})
})
