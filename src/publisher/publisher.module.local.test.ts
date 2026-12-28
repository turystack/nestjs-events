import { Test } from '@nestjs/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'

import { defineEvent } from '@/contract/event.js'
import { PublisherModule } from '@/publisher/publisher.module.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import type { PublisherModuleOptions } from '@/publisher/publisher.types.js'

/** The SDK is replaced: the client records its options, `send` every command. */
const sdk = vi.hoisted(() => ({
	clientOptions: [] as unknown[],
	send: vi.fn(async () => ({
		Entries: [
			{
				EventId: 'e-1',
			},
		],
		FailedEntryCount: 0,
	})),
}))

/** The resolver is replaced: no test reaches DNS. */
const dns = vi.hoisted(() => ({
	answer: [] as {
		address: string
		family: number
	}[],
	hosts: [] as string[],
}))

vi.mock('node:dns/promises', () => ({
	lookup: async (host: string) => {
		dns.hosts.push(host)
		return dns.answer
	},
}))

vi.mock('@aws-sdk/client-eventbridge', () => ({
	DescribeEventBusCommand: class {
		constructor(readonly input: unknown) {}
	},
	EventBridgeClient: class {
		send = sdk.send
		constructor(options: unknown) {
			sdk.clientOptions.push(options)
		}
	},
	PutEventsCommand: class {
		constructor(readonly input: unknown) {}
	},
}))

const OrderCreated = defineEvent(
	'order.created',
	z.object({
		orderId: z.string(),
	}),
)

async function publishOnce(options: PublisherModuleOptions) {
	const moduleRef = await Test.createTestingModule({
		imports: [
			PublisherModule.registerAsync({
				useFactory: () => options,
			}),
		],
	}).compile()
	const publisher = moduleRef.get(PublisherService)
	publisher.publish(OrderCreated, {
		orderId: '1',
	})
	await publisher.flush()
	const [command] = sdk.send.mock.calls.at(-1) as unknown as [
		{
			input: {
				Entries: {
					EventBusName: string
				}[]
			}
		},
	]
	return command.input.Entries[0]
}

describe('PublisherModule — a bus read from the configuration, a local emulator', () => {
	const KEYS = [
		'EVENT_BUS_NAME',
		'AWS_ENDPOINT_URL',
	] as const
	let saved: Partial<Record<(typeof KEYS)[number], string>>

	beforeEach(() => {
		saved = {}
		for (const key of KEYS) {
			saved[key] = process.env[key]
			delete process.env[key]
		}
		sdk.clientOptions.length = 0
		sdk.send.mockClear()
		dns.answer = []
		dns.hosts.length = 0
	})

	afterEach(() => {
		for (const key of KEYS) {
			const value = saved[key]
			if (value === undefined) {
				delete process.env[key]
			} else {
				process.env[key] = value
			}
		}
	})

	it('publishes to aws.busName when the process environment has no EVENT_BUS_NAME', async () => {
		const entry = await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'joao-acme-bus',
			},
			project: 'acme',
		})
		expect(entry.EventBusName).toBe('joao-acme-bus')
	})

	it('refuses the E2E target’s bus without an emulator, as the local one', async () => {
		await expect(
			publishOnce({
				adapter: 'aws',
				aws: {
					busName: 'e2e-acme-bus',
				},
				project: 'acme',
			}),
		).rejects.toThrow(
			/e2e-acme-bus is the local emulator's bus, but no emulator is set/,
		)
	})

	it('refuses the local stage’s bus without an emulator — it would publish to AWS with the machine’s credentials', async () => {
		await expect(
			publishOnce({
				adapter: 'aws',
				aws: {
					busName: 'local-acme-bus',
				},
				project: 'acme',
			}),
		).rejects.toThrow(/local emulator's bus, but no emulator is set/)
		process.env.EVENT_BUS_NAME = 'local-acme-bus'
		await expect(
			publishOnce({
				adapter: 'aws',
				project: 'acme',
			}),
		).rejects.toThrow(/no emulator is set/)
		expect(sdk.clientOptions).toEqual([])
	})

	it('publishes to the local bus from a function on the emulator, which sets AWS_ENDPOINT_URL itself', async () => {
		process.env.AWS_ENDPOINT_URL = 'http://floci:4566'
		process.env.EVENT_BUS_NAME = 'local-acme-bus'
		const entry = await publishOnce({
			adapter: 'aws',
			project: 'acme',
		})
		expect(entry.EventBusName).toBe('local-acme-bus')
		process.env.AWS_ENDPOINT_URL = 'https://events.us-east-1.amazonaws.com'
		await expect(
			publishOnce({
				adapter: 'aws',
				project: 'acme',
			}),
		).rejects.toThrow(/no emulator is set/)
	})

	it('hands the SDK the origin it checked, not the string it was given', async () => {
		await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://127.0.0.1:4566\\@evil.example/',
			},
			project: 'acme',
		})
		expect(sdk.clientOptions.at(-1)).toMatchObject({
			endpoint: 'http://127.0.0.1:4566',
		})
	})

	it('refuses a docker service name that resolves to a public address — a search domain completed it', async () => {
		dns.answer = [
			{
				address: '203.0.113.7',
				family: 4,
			},
		]
		await expect(
			publishOnce({
				adapter: 'aws',
				aws: {
					busName: 'local-acme-bus',
					emulator: 'http://floci:4566',
				},
				project: 'acme',
			}),
		).rejects.toThrow(/resolves to 203\.0\.113\.7/)
		expect(sdk.clientOptions).toEqual([])
		dns.answer = [
			{
				address: '172.18.0.3',
				family: 4,
			},
		]
		await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://floci:4566',
			},
			project: 'acme',
		})
		expect(sdk.clientOptions.at(-1)).toMatchObject({
			endpoint: 'http://floci:4566',
		})
		expect(dns.hosts).toEqual([
			'floci',
			'floci',
		])
	})

	it('pins the address a docker service name resolved to at boot — a later DNS answer (rebinding) is never asked', async () => {
		dns.answer = [
			{
				address: '172.18.0.3',
				family: 4,
			},
		]
		await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://floci:4566',
			},
			project: 'acme',
		})
		const options = sdk.clientOptions.at(-1) as {
			requestHandler: {
				httpAgent: {
					options: {
						lookup: (
							host: string,
							options: object,
							callback: (error: unknown, address: unknown) => void,
						) => void
					}
				}
			}
		}
		// the resolver now answers a public address: the socket never asks it
		dns.answer = [
			{
				address: '203.0.113.7',
				family: 4,
			},
		]
		const resolved = await new Promise((resolve) =>
			options.requestHandler.httpAgent.options.lookup(
				'floci',
				{
					all: true,
				},
				(_error, address) => resolve(address),
			),
		)
		expect(resolved).toEqual([
			{
				address: '172.18.0.3',
				family: 4,
			},
		])
		expect(dns.hosts).toEqual([
			'floci',
		])
	})

	it('adds no request handler for a loopback literal — nothing to pin', async () => {
		await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://127.0.0.1:4566',
			},
			project: 'acme',
		})
		expect(sdk.clientOptions.at(-1)).not.toHaveProperty('requestHandler')
		expect(dns.hosts).toEqual([])
	})

	it('builds the client on aws.emulator, signed with the emulator keys whatever else is given', async () => {
		await publishOnce({
			adapter: 'aws',
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://127.0.0.1:4566',
				region: 'us-east-1',
			},
			project: 'acme',
		})
		expect(sdk.clientOptions.at(-1)).toEqual({
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
			endpoint: 'http://127.0.0.1:4566',
			region: 'us-east-1',
		})
	})

	it.each([
		'https://events.us-east-1.amazonaws.com',
		'http://10.0.0.5:4566',
		'not a url',
	])('refuses to boot with aws.emulator %s — never AWS', async (emulator) => {
		await expect(
			publishOnce({
				adapter: 'aws',
				aws: {
					busName: 'local-acme-bus',
					emulator,
				},
				project: 'acme',
			}),
		).rejects.toThrow(/aws\.emulator/)
		expect(sdk.clientOptions).toEqual([])
	})

	it('leaves the endpoint to the SDK when none is given', async () => {
		process.env.EVENT_BUS_NAME = 'dev-acme-bus'
		const entry = await publishOnce({
			adapter: 'aws',
			project: 'acme',
		})
		expect(entry.EventBusName).toBe('dev-acme-bus')
		expect(sdk.clientOptions.at(-1)).not.toHaveProperty('endpoint')
	})

	it('asks the emulator for the bus at boot, and only the emulator', async () => {
		await publishOnce({
			aws: {
				busName: 'local-acme-bus',
				emulator: 'http://127.0.0.1:4566',
			},
			project: 'acme',
		})
		const [probe] = sdk.send.mock.calls[0] as unknown as [
			{
				input: unknown
			},
		]
		expect(probe.input).toEqual({
			Name: 'local-acme-bus',
		})
		sdk.send.mockClear()
		process.env.EVENT_BUS_NAME = 'dev-acme-bus'
		await publishOnce({
			project: 'acme',
		})
		// on AWS nothing is asked before the first publish
		expect(sdk.send).toHaveBeenCalledTimes(1)
	})

	it('still refuses to boot with no bus at all', async () => {
		await expect(
			publishOnce({
				adapter: 'aws',
				aws: {
					busName: '',
				},
				project: 'acme',
			}),
		).rejects.toThrow(/EVENT_BUS_NAME is not set/)
	})
})
