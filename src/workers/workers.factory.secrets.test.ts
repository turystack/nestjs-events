import { Module } from '@nestjs/common'
import { afterEach, expect, it, vi } from 'vitest'

import { AwsServerlessAdapter } from '@/workers/aws/index.js'
import { SERVERLESS_ADAPTER } from '@/workers/workers.constants.js'
import { Handler } from '@/workers/workers.decorator.js'
import { Serverless } from '@/workers/workers.factory.js'
import { ServerlessService } from '@/workers/workers.service.js'

const readParameters = vi.fn(async (names: readonly string[]) => {
	return new Map(
		names.map(
			(
				name,
			): [
				string,
				string,
			] => [
				name,
				`value of ${name}`,
			],
		),
	)
})

vi.mock('@/workers/aws/aws.parameters.js', () => ({
	readParameters: (names: readonly string[]) => readParameters(names),
}))

afterEach(() => {
	vi.unstubAllEnvs()
	delete process.env.PAYMENT_TOKEN
})

it('reads the secrets before any provider of the module is created, once', async () => {
	vi.stubEnv('SECRETS_NAMES', 'PAYMENT_TOKEN')
	vi.stubEnv('SECRETS_PREFIX', '/dev/acme')
	const seen: (string | undefined)[] = []

	class NightlyHandler {
		async execute() {}
	}
	Handler(
		'schedule',
		{
			deduplication: {
				disabled: 'writes nothing',
			},
		},
		{
			trigger: {
				schedule: 'rate(1 hour)',
			},
		},
	)(NightlyHandler)

	class AppModule {}
	Module({
		providers: [
			NightlyHandler,
			ServerlessService,
			{
				provide: SERVERLESS_ADAPTER,
				useValue: new AwsServerlessAdapter(),
			},
			{
				provide: 'configuration',
				useFactory: () => {
					seen.push(process.env.PAYMENT_TOKEN)
					return {}
				},
			},
		],
	})(AppModule)

	const handler = Serverless.create(AppModule)
	expect(readParameters).not.toHaveBeenCalled()
	await handler({}, {})
	await handler({}, {})

	expect(seen).toEqual([
		'value of /dev/acme/PAYMENT_TOKEN',
	])
	expect(readParameters).toHaveBeenCalledTimes(1)
})
