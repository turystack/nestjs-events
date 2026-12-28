import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

import { Test } from '@nestjs/testing'
import { afterEach, describe, expect, it } from 'vitest'

import { AwsAdapter } from '@/publisher/aws/index.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import { PublisherModule } from '@/publisher/publisher.module.js'

/**
 * The boot of an app on the local emulator, with the real SDK, against
 * what a developer machine can be: no emulator listening, an emulator
 * without the bus (`infra:local` never ran), and one that has it. The
 * shared Floci is never touched: a closed port and a stand-in server on
 * 127.0.0.1 play the emulator.
 */

const servers: Server[] = []

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map(
			(server) =>
				new Promise<void>((resolve) => {
					server.close(() => resolve())
				}),
		),
	)
})

/** An EventBridge stand-in: every request answers `status` with `body` (JSON 1.1). */
async function emulatorAnswering(
	status: number,
	body: Record<string, unknown>,
	seen: string[] = [],
): Promise<string> {
	const server = createServer((request, response) => {
		seen.push(String(request.headers['x-amz-target']))
		request.resume()
		request.on('end', () => {
			response.writeHead(status, {
				'content-type': 'application/x-amz-json-1.1',
			})
			response.end(JSON.stringify(body))
		})
	})
	servers.push(server)
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve())
	})
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** A port nothing listens on: bound, read, then released. */
async function closedPort(): Promise<string> {
	const server = createServer()
	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve())
	})
	const { port } = server.address() as AddressInfo
	await new Promise<void>((resolve) => {
		server.close(() => resolve())
	})
	return `http://127.0.0.1:${port}`
}

function boot(emulator: string) {
	return Test.createTestingModule({
		imports: [
			PublisherModule.registerAsync({
				useFactory: () => ({
					aws: {
						busName: 'local-acme-bus',
						emulator,
						region: 'us-east-1',
					},
					project: 'acme',
				}),
			}),
		],
	}).compile()
}

describe('PublisherModule on the local emulator — the boot asks for the bus', () => {
	it('fails the boot when no emulator answers, saying what to run', async () => {
		const emulator = await closedPort()

		await expect(boot(emulator)).rejects.toThrow(
			`[events] the local emulator at ${emulator} does not answer`,
		)
		await expect(boot(emulator)).rejects.toThrow(
			'run `pnpm docker:up` and `pnpm infra:local`',
		)
	})

	it('fails the boot when the emulator has no such bus — infra:local never ran', async () => {
		const emulator = await emulatorAnswering(400, {
			__type: 'ResourceNotFoundException',
			message: 'Event bus local-acme-bus does not exist.',
		})

		await expect(boot(emulator)).rejects.toThrow(
			`[events] the bus local-acme-bus does not exist on the local emulator at ${emulator} — run \`pnpm docker:up\` and \`pnpm infra:local\``,
		)
	})

	it('boots on the bus adapter when the emulator answers for the bus', async () => {
		const seen: string[] = []
		const emulator = await emulatorAnswering(
			200,
			{
				Arn: 'arn:aws:events:us-east-1:000000000000:event-bus/local-acme-bus',
				Name: 'local-acme-bus',
			},
			seen,
		)

		const moduleRef = await boot(emulator)

		expect(moduleRef.get(PUBLISHER_ADAPTER)).toBeInstanceOf(AwsAdapter)
		expect(seen).toEqual([
			'AWSEvents.DescribeEventBus',
		])
	})
})
