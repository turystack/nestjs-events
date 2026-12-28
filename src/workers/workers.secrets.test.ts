import { beforeEach, describe, expect, it, vi } from 'vitest'

import { loadSecretEnvironment } from '@/workers/workers.secrets.js'

const sent: string[][] = []
const stored = new Map<string, string>()

vi.mock('@aws-sdk/client-ssm', () => ({
	GetParametersCommand: class {
		constructor(
			readonly input: {
				Names: string[]
				WithDecryption: boolean
			},
		) {}
	},
	SSMClient: class {
		async send({
			input,
		}: {
			input: {
				Names: string[]
				WithDecryption: boolean
			}
		}) {
			sent.push(input.Names)
			return {
				InvalidParameters: input.Names.filter((name) => !stored.has(name)),
				Parameters: input.Names.filter((name) => stored.has(name)).map(
					(Name) => ({
						Name,
						Value: input.WithDecryption ? stored.get(Name) : 'ciphertext',
					}),
				),
			}
		}
	},
}))

const keys = Array.from(
	{
		length: 23,
	},
	(_, index) => `KEY_${index}`,
)

function environmentOf(names: string[]): NodeJS.ProcessEnv {
	return {
		SECRETS_NAMES: names.join(','),
		SECRETS_PREFIX: '/dev/acme',
	}
}

beforeEach(() => {
	sent.length = 0
	stored.clear()
	for (const key of keys) {
		stored.set(`/dev/acme/${key}`, `value of ${key}`)
	}
})

describe('loadSecretEnvironment — the secrets, read from SSM on the cold start', () => {
	it('reads every name decrypted, ten per call, and fills the environment', async () => {
		const environment = environmentOf(keys)
		await loadSecretEnvironment(environment)

		expect(sent.map((names) => names.length)).toEqual([
			10,
			10,
			3,
		])
		expect(environment).toMatchObject({
			KEY_0: 'value of KEY_0',
			KEY_22: 'value of KEY_22',
		})
	})

	it('reads once per process', async () => {
		const environment = environmentOf(keys)
		await loadSecretEnvironment(environment)
		await loadSecretEnvironment(environment)

		expect(sent).toHaveLength(3)
	})

	it('asks SSM nothing in a process the stack gave no names to', async () => {
		await loadSecretEnvironment({})

		expect(sent).toEqual([])
	})

	it('fails with the names that do not exist, never a value, and fills nothing', async () => {
		stored.delete('/dev/acme/KEY_1')
		const environment = environmentOf([
			'KEY_0',
			'KEY_1',
		])

		await expect(loadSecretEnvironment(environment)).rejects.toThrow(
			/^\[events\] 1 secret\(s\) missing in SSM: \/dev\/acme\/KEY_1$/,
		)
		expect(environment).not.toHaveProperty('KEY_0')
	})
})
