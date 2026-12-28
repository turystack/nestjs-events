import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
	BUCKET_ENV_KEY,
	BUS_ENV_KEY,
	ENV_SIZE_LIMIT,
	envSize,
	findWorkspaceRoot,
	INFRA_ENV_KEYS,
	LAMBDA_RESERVED_KEYS,
	namePrefix,
	partitionEnvKeys,
	readEnvKeys,
	SST_ENV_RESERVE,
	ssmPrefix,
} from '@/infra/infra.env.js'
import { InfraError } from '@/infra/infra.errors.js'

let directory: string

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-env-'))
})

afterEach(() => {
	rmSync(directory, {
		force: true,
		recursive: true,
	})
})

function write(relative: string, content: string) {
	const file = path.join(directory, relative)
	mkdirSync(path.dirname(file), {
		recursive: true,
	})
	writeFileSync(file, content)
	return file
}

describe('constants', () => {
	it('keeps Lambda limits in one place', () => {
		expect(ENV_SIZE_LIMIT).toBe(4096)
		expect(SST_ENV_RESERVE).toBe(256)
		expect(BUS_ENV_KEY).toBe('EVENT_BUS_NAME')
		expect(LAMBDA_RESERVED_KEYS.has('AWS_REGION')).toBe(true)
		expect(LAMBDA_RESERVED_KEYS.has('AWS_SESSION_TOKEN')).toBe(true)
	})
})

describe('findWorkspaceRoot', () => {
	it('finds pnpm-workspace.yaml from a nested directory', () => {
		write('pnpm-workspace.yaml', 'packages: []\n')
		const nested = path.join(directory, 'apps', 'workers', 'src')
		mkdirSync(nested, {
			recursive: true,
		})

		expect(findWorkspaceRoot(nested)).toBe(path.resolve(directory))
	})

	it('returns the start directory when it is the root', () => {
		write('pnpm-workspace.yaml', '')

		expect(findWorkspaceRoot(directory)).toBe(path.resolve(directory))
	})

	it('stops at the nearest workspace', () => {
		write('pnpm-workspace.yaml', '')
		write('inner/pnpm-workspace.yaml', '')
		const nested = path.join(directory, 'inner', 'app')
		mkdirSync(nested, {
			recursive: true,
		})

		expect(findWorkspaceRoot(nested)).toBe(path.join(directory, 'inner'))
	})

	it('throws an InfraError when no workspace exists above', () => {
		// os.tmpdir() lives outside any pnpm workspace on a sane machine.
		const nested = path.join(directory, 'a', 'b')
		mkdirSync(nested, {
			recursive: true,
		})

		expect(() => findWorkspaceRoot(nested)).toThrow(InfraError)
		expect(() => findWorkspaceRoot(nested)).toThrow(
			`No pnpm-workspace.yaml above ${nested} — the workers app must live inside the monorepo`,
		)
	})
})

describe('readEnvKeys', () => {
	it('names nothing without the file: only a developer has one', () => {
		expect(readEnvKeys(path.join(directory, '.env'))).toEqual([])
	})

	it('returns sorted, unique key names and ignores everything else', () => {
		const file = write(
			'.env',
			[
				'# a comment',
				'',
				'   ',
				'ZETA=1',
				'export ALPHA=2',
				'  INDENTED = spaced',
				'DUPLICATE=a',
				'DUPLICATE=b',
				'_UNDERSCORE=',
				'lower_case=ok',
				'# COMMENTED=out',
				'NO_EQUALS',
				'1STARTS_WITH_DIGIT=x',
				'HAS-DASH=x',
				'VALUE_WITH_EQUALS=a=b=c',
				'QUOTED="x # y"',
			].join('\n'),
		)

		expect(readEnvKeys(file)).toEqual([
			'ALPHA',
			'DUPLICATE',
			'INDENTED',
			'QUOTED',
			'VALUE_WITH_EQUALS',
			'ZETA',
			'_UNDERSCORE',
			'lower_case',
		])
	})

	it('handles CRLF line endings', () => {
		const file = write('.env', 'A=1\r\nB=2\r\n')

		expect(readEnvKeys(file)).toEqual([
			'A',
			'B',
		])
	})

	it('returns an empty list for an empty file', () => {
		expect(readEnvKeys(write('.env', ''))).toEqual([])
	})
})

describe('partitionEnvKeys', () => {
	it('splits SSM keys from the bus key and Lambda-reserved keys', () => {
		expect(
			partitionEnvKeys([
				'AWS_REGION',
				'DATABASE_URL',
				'EVENT_BUS_NAME',
				'LAMBDA_TASK_ROOT',
				'REDIS_URL',
			]),
		).toEqual({
			infra: [],
			provided: [
				'EVENT_BUS_NAME',
			],
			reserved: [
				'AWS_REGION',
				'LAMBDA_TASK_ROOT',
			],
			ssm: [
				'DATABASE_URL',
				'REDIS_URL',
			],
		})
	})

	it('skips every AWS_* key, which would override the execution role', () => {
		expect(
			partitionEnvKeys([
				'AWS_ENDPOINT_URL',
				'AWS_PROFILE',
				'AWS_SDK_LOAD_CONFIG',
				'AWSOME_FLAG',
			]),
		).toEqual({
			infra: [],
			provided: [],
			reserved: [
				'AWS_ENDPOINT_URL',
				'AWS_PROFILE',
				'AWS_SDK_LOAD_CONFIG',
			],
			ssm: [
				'AWSOME_FLAG',
			],
		})
	})

	it('keeps the WORKERS_* infra keys out of the function environment', () => {
		expect(
			partitionEnvKeys([
				'DATABASE_URL',
				'WORKERS_ROLE_ARN',
				'WORKERS_VPC_SECURITY_GROUPS',
				'WORKERS_VPC_SUBNETS',
			]),
		).toEqual({
			infra: [
				'WORKERS_ROLE_ARN',
				'WORKERS_VPC_SECURITY_GROUPS',
				'WORKERS_VPC_SUBNETS',
			],
			provided: [],
			reserved: [],
			ssm: [
				'DATABASE_URL',
			],
		})
	})

	it('returns empty groups for no keys', () => {
		expect(partitionEnvKeys([])).toEqual({
			infra: [],
			provided: [],
			reserved: [],
			ssm: [],
		})
	})
})

describe('ssmPrefix', () => {
	it('puts the stage first: /<stage>/<project>', () => {
		expect(ssmPrefix('acme', 'dev')).toBe('/dev/acme')
	})
})

describe('namePrefix', () => {
	it('puts the stage first: <stage>-<project>', () => {
		expect(namePrefix('acme', 'dev')).toBe('dev-acme')
	})
})

describe('provided keys', () => {
	it('sends BUCKET_NAME through SSM when the stack creates no bucket', () => {
		const keys = [
			'BUCKET_NAME',
			'DATABASE_URL',
			'EVENT_BUS_NAME',
		]
		const expected = {
			infra: [],
			provided: [
				'EVENT_BUS_NAME',
			],
			reserved: [],
			ssm: [
				'BUCKET_NAME',
				'DATABASE_URL',
			],
		}

		expect(partitionEnvKeys(keys)).toEqual(expected)
		expect(
			partitionEnvKeys(keys, {
				bucket: false,
			}),
		).toEqual(expected)
	})

	it('treats BUCKET_NAME like EVENT_BUS_NAME when the stack creates the bucket', () => {
		expect(BUCKET_ENV_KEY).toBe('BUCKET_NAME')
		expect(
			partitionEnvKeys(
				[
					'BUCKET_NAME',
					'DATABASE_URL',
					'EVENT_BUS_NAME',
				],
				{
					bucket: true,
				},
			),
		).toEqual({
			infra: [],
			provided: [
				'BUCKET_NAME',
				'EVENT_BUS_NAME',
			],
			reserved: [],
			ssm: [
				'DATABASE_URL',
			],
		})
	})
})

describe('envSize', () => {
	it('measures the serialized map, quotes and separators included', () => {
		expect(
			envSize({
				A: '1',
				LONGER: 'value',
			}),
		).toBe('{"A":"1","LONGER":"value"}'.length)
	})

	it('counts UTF-8 bytes, not characters', () => {
		expect(
			envSize({
				K: 'ção',
			}),
		).toBe('{"K":""}'.length + 5)
		expect(
			envSize({
				K: '🚀',
			}),
		).toBe('{"K":""}'.length + 4)
	})

	it('counts an escaped newline as two bytes', () => {
		expect(
			envSize({
				PEM: 'a\nb',
			}),
		).toBe('{"PEM":"a\\nb"}'.length)
	})

	it('is 2 for an empty environment', () => {
		expect(envSize({})).toBe(2)
	})
})

describe('INFRA_ENV_KEYS', () => {
	it('names the role and VPC keys', () => {
		expect(INFRA_ENV_KEYS).toEqual({
			role: 'WORKERS_ROLE_ARN',
			securityGroups: 'WORKERS_VPC_SECURITY_GROUPS',
			subnets: 'WORKERS_VPC_SUBNETS',
		})
	})

	it('partitions infra keys out of the function environment', () => {
		expect(
			partitionEnvKeys([
				'DATABASE_URL',
				'WORKERS_ROLE_ARN',
				'WORKERS_VPC_SECURITY_GROUPS',
				'WORKERS_VPC_SUBNETS',
				'WORKERS_OTHER',
			]),
		).toEqual({
			infra: [
				'WORKERS_ROLE_ARN',
				'WORKERS_VPC_SECURITY_GROUPS',
				'WORKERS_VPC_SUBNETS',
			],
			provided: [],
			reserved: [],
			ssm: [
				'DATABASE_URL',
				'WORKERS_OTHER',
			],
		})
	})
})
