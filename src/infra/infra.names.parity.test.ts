import * as infra from '@turystack/infra/names'
import * as config from '@turystack/nestjs-config/env'
import { describe, expect, it } from 'vitest'

import * as names from '@/infra/infra.names.js'

/**
 * `infra.names.ts` is a copy of `@turystack/infra`'s naming (this package
 * does not depend on it, nor it on this one) and of the stage rule of
 * `@turystack/nestjs-config/env`. These vectors hold the three together: a
 * change to one that the others do not make fails here.
 */

const STAGES = [
	'dev',
	'stg',
	'prd',
	'joao',
	'a',
	'christopher1',
	'x1y2z3',
]

const PROJECTS = [
	'acme',
	'a',
	'acme-marketplace',
	'x-y-z',
	'platform',
]

const MIDDLES = [
	'',
	'workers',
	'eml-send-email',
	'trl-translate-content',
	'bil-expire-checkout-sessions',
	'ntf-notify-organization-members-daily',
	'bil-recompute-organization-usage-totals',
	`cat-${'x'.repeat(40)}`,
	`svc-${'ab-'.repeat(30)}c`,
	'files-abc123',
	`${'b'.repeat(55)}-abc123`,
]

/** `[domain, handler]` pairs, the owner's examples and the edges of the 25-character cap. */
const HANDLERS: Array<
	[
		string,
		string,
	]
> = [
	[
		'eml',
		'send-email',
	],
	[
		'trl',
		'translate-content',
	],
	[
		'bil',
		'expire-checkout-sessions',
	],
	[
		'bil',
		'a'.repeat(25),
	],
	[
		'ntf',
		'notify-organization-members-daily',
	],
]

describe('naming parity with @turystack/infra and @turystack/nestjs-config', () => {
	it('spells every name of every vector as @turystack/infra does', () => {
		let compared = 0
		for (const stage of STAGES) {
			for (const project of PROJECTS) {
				for (const middle of MIDDLES) {
					for (const type of Object.keys(
						names.RESOURCE_NAME_LIMITS,
					) as names.ResourceType[]) {
						expect(names.awsResourceName(stage, project, middle, type)).toBe(
							infra.awsResourceName(stage, project, middle, type),
						)
						compared += 1
					}
				}
			}
		}
		expect(compared).toBe(
			STAGES.length *
				PROJECTS.length *
				MIDDLES.length *
				Object.keys(names.RESOURCE_NAME_LIMITS).length,
		)
	})

	it('shares the limits, the hash length and the helpers', () => {
		expect(names.RESOURCE_NAME_LIMITS).toEqual(infra.RESOURCE_NAME_LIMITS)
		expect(names.RESOURCE_NAME_HASH_LENGTH).toBe(
			infra.RESOURCE_NAME_HASH_LENGTH,
		)
		expect(names.PROJECT_NAME_MAX_LENGTH).toBe(infra.PROJECT_NAME_MAX_LENGTH)
		expect(names.PROJECT_NAME_PATTERN.source).toBe(
			infra.PROJECT_NAME_PATTERN.source,
		)
		expect(names.busName('joao', 'acme')).toBe(infra.busName('joao', 'acme'))
		expect(names.workersRoleName('joao', 'acme')).toBe(
			infra.workersRoleName('joao', 'acme'),
		)
		for (const stage of STAGES) {
			for (const project of PROJECTS) {
				expect(names.idempotencyTableName(stage, project)).toBe(
					infra.idempotencyTableName(stage, project),
				)
			}
		}
		expect(names.HANDLER_NAME_MAX_LENGTH).toBe(infra.HANDLER_NAME_MAX_LENGTH)
		expect(names.HANDLER_NAME_PATTERN.source).toBe(
			infra.HANDLER_NAME_PATTERN.source,
		)
		expect(names.DOMAIN_CODE_PATTERN.source).toBe(
			infra.DOMAIN_CODE_PATTERN.source,
		)
		expect(names.LIBRARY_DOMAIN_CODES).toEqual(infra.LIBRARY_DOMAIN_CODES)
	})

	it('spells every handler’s bundle and resources as @turystack/infra does', () => {
		for (const stage of STAGES) {
			for (const project of PROJECTS) {
				for (const [domain, handler] of HANDLERS) {
					expect(names.workersBundleName(domain, handler)).toBe(
						infra.workersBundleName(domain, handler),
					)
					for (const type of [
						'dlq',
						'fn',
						'q',
						'rule',
						'sch',
					] as const) {
						expect(
							names.workersResourceName(stage, project, domain, handler, type),
						).toBe(
							infra.workersResourceName(stage, project, domain, handler, type),
						)
					}
				}
			}
		}
	})

	it.each([
		[
			'email',
			'send-email',
		],
		[
			'eml',
			'SendEmail',
		],
		[
			'eml',
			'send--email',
		],
	])(
		'refuses domain %j, handler %j as @turystack/infra does',
		(domain, handler) => {
			expect(() => names.workersBundleName(domain, handler)).toThrow()
			expect(() => infra.workersBundleName(domain, handler)).toThrow()
		},
	)

	it.each([
		...STAGES,
		'',
		'joao-x',
		'Joao',
		'1joao',
		'joao_x',
		'christopher12',
		...config.RESERVED_STAGE_NAMES,
	])('judges the stage %j as @turystack/nestjs-config does', (stage) => {
		expect(names.stageNameProblem(stage) === undefined).toBe(
			config.isStageName(stage),
		)
	})

	it('keeps the stage rule’s constants equal', () => {
		expect(names.STAGE_NAME_MAX_LENGTH).toBe(config.STAGE_NAME_MAX_LENGTH)
		expect(names.STAGE_NAME_PATTERN.source).toBe(
			config.STAGE_NAME_PATTERN.source,
		)
		expect(names.RESERVED_STAGE_NAMES).toEqual(config.RESERVED_STAGE_NAMES)
	})

	it.each([
		[
			'joao',
			'acme-',
		],
		[
			'joao',
			'acme-marketplace1',
		],
		[
			'joao-x',
			'acme',
		],
	])(
		'refuses stage %j, project %j as @turystack/infra does',
		(stage, project) => {
			expect(() => names.awsResourceName(stage, project, 'x', 'fn')).toThrow()
			expect(() => infra.awsResourceName(stage, project, 'x', 'fn')).toThrow()
		},
	)
})
