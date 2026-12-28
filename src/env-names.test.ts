import {
	streamEnvName as catalogStreamEnvName,
	ENV,
	type EnvName,
	isCatalogued,
} from '@turystack/nestjs-config/env'
import { describe, expect, it } from 'vitest'

import {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	INFRA_ENV_KEYS,
	streamEnvName,
} from '@/infra/infra.env.js'
import { EVENT_BUS_ENV } from '@/publisher/publisher.types.js'

// The publisher and the stack are a deploy CLI and a runtime that must not
// require `@turystack/nestjs-config`, so they keep their literals and this
// test holds each one to the catalog's spelling.
const SPELLED: Record<string, EnvName> = {
	BUCKET_ENV_KEY: 'BUCKET_NAME',
	BUS_ENV_KEY: 'EVENT_BUS_NAME',
	EVENT_BUS_ENV: 'EVENT_BUS_NAME',
	'INFRA_ENV_KEYS.role': 'WORKERS_ROLE_ARN',
	'INFRA_ENV_KEYS.securityGroups': 'WORKERS_VPC_SECURITY_GROUPS',
	'INFRA_ENV_KEYS.subnets': 'WORKERS_VPC_SUBNETS',
}

const USED: Record<string, string> = {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	EVENT_BUS_ENV,
	'INFRA_ENV_KEYS.role': INFRA_ENV_KEYS.role,
	'INFRA_ENV_KEYS.securityGroups': INFRA_ENV_KEYS.securityGroups,
	'INFRA_ENV_KEYS.subnets': INFRA_ENV_KEYS.subnets,
}

describe('env names the publisher and the stack spell', () => {
	it.each(Object.entries(USED))(
		'%s is the catalog name %s',
		(constant, name) => {
			expect(name).toBe(SPELLED[constant])
			expect(Object.hasOwn(ENV, name)).toBe(true)
		},
	)

	it('covers every infra key', () => {
		expect(Object.keys(INFRA_ENV_KEYS).length).toBe(3)
	})
})

describe('STREAM_<TABLE>, the stack spelling of the catalog pattern', () => {
	it.each([
		'order',
		'order_item',
		'order-item',
		'orderItem',
		'audit_event2',
		'OrderItem',
	])('%s spells the catalog name', (table) => {
		const name = streamEnvName(table)
		expect(name).toBe(catalogStreamEnvName(table))
		expect(isCatalogued(name)).toBe(true)
	})
})
