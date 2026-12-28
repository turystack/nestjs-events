import { describe, expect, it } from 'vitest'

import * as guard from '@/infra/infra.local.guard.js'
import { localTarget } from '@/infra/infra.local.js'
import { emulatorAddressProblem } from '@/publisher/publisher.emulator.js'

const LOCAL = {
	AWS_ACCESS_KEY_ID: 'test',
	AWS_ENDPOINT_URL: 'http://127.0.0.1:4566',
	AWS_SECRET_ACCESS_KEY: 'test',
}

describe('@turystack/nestjs-events/local', () => {
	it('exposes the guard of `local` itself, not a copy', () => {
		expect(Object.keys(guard).sort()).toEqual([
			'InfraError',
			'LOCAL_CREDENTIALS',
			'emulatorAddressProblem',
			'emulatorEndpointProblem',
			'emulatorRequestHandler',
			'isEmulatorHost',
			'localTarget',
			'resolveEmulatorHost',
		])
		expect(guard.localTarget).toBe(localTarget)
		expect(guard.emulatorAddressProblem).toBe(emulatorAddressProblem)
	})

	it('accepts the emulator and refuses an account', () => {
		expect(guard.localTarget(LOCAL)).toEqual({
			endpoint: 'http://127.0.0.1:4566',
			region: 'us-east-1',
		})
		expect(() =>
			guard.localTarget({
				...LOCAL,
				AWS_ENDPOINT_URL: 'https://sqs.us-east-1.amazonaws.com',
			}),
		).toThrow(guard.InfraError)
		expect(() =>
			guard.localTarget({
				...LOCAL,
				AWS_PROFILE: 'prod',
			}),
		).toThrow(/AWS_PROFILE/)
		expect(() =>
			guard.localTarget({
				...LOCAL,
				AWS_ACCESS_KEY_ID: 'not-the-emulator-key',
			}),
		).toThrow(/emulator keys/)
	})
})
