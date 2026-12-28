import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'

import {
	EventBridgeClient,
	PutEventsCommand,
} from '@aws-sdk/client-eventbridge'
import { describe, expect, it, vi } from 'vitest'

import {
	type EmulatorHostLookup,
	emulatorAddressProblem,
	emulatorEndpointProblem,
	emulatorRequestHandler,
	pinnedLookup,
	resolveEmulatorHost,
} from '@/publisher/publisher.emulator.js'

describe('emulatorEndpointProblem — the host as the SDK will parse it', () => {
	it.each([
		'http://127.0.0.1:4566',
		'http://0x7f.1:4566',
		'http://2130706433:4566',
		'http://LOCALHOST:4566',
		'http://[::1]:4566',
		'http://floci:4566',
		'http://127.0.0.1:4566\\@evil.example',
	])('accepts %s — this machine or one label', (endpoint) => {
		expect(emulatorEndpointProblem(endpoint)).toBeUndefined()
	})

	it.each([
		'http://127.0.0.1.evil.example',
		'http://localhost@evil.example',
		'http://evil.example#@127.0.0.1',
		'http://[::ffff:8.8.8.8]',
		'http://[::ffff:7f00:1]',
		'http://localhost.',
		'http://floci.',
		'http://0.0.0.0:4566',
		'ftp://127.0.0.1',
	])('refuses %s', (endpoint) => {
		expect(emulatorEndpointProblem(endpoint)).toBeDefined()
	})
})

describe('emulatorAddressProblem — a service name must resolve to a private network', () => {
	const answering =
		(
			...addresses: [
				string,
				number,
			][]
		): EmulatorHostLookup =>
		async () =>
			addresses.map(([address, family]) => ({
				address,
				family,
			}))

	it('never looks up a loopback literal or localhost', async () => {
		const lookup = vi.fn(answering())
		for (const endpoint of [
			'http://127.0.0.1:4566',
			'http://localhost:4566',
			'http://[::1]:4566',
		]) {
			expect(await emulatorAddressProblem(endpoint, lookup)).toBeUndefined()
		}
		expect(lookup).not.toHaveBeenCalled()
	})

	it.each([
		[
			'172.18.0.3',
			4,
		],
		[
			'10.1.2.3',
			4,
		],
		[
			'192.168.65.2',
			4,
		],
		[
			'127.0.0.1',
			4,
		],
		[
			'fd00::3',
			6,
		],
		[
			'::ffff:172.18.0.3',
			6,
		],
	] as [
		string,
		number,
	][])('accepts a service name resolving to %s', async (address, family) => {
		expect(
			await emulatorAddressProblem(
				'http://floci:4566',
				answering([
					address,
					family,
				]),
			),
		).toBeUndefined()
	})

	it('refuses a name with any public address — a search domain completed it', async () => {
		expect(
			await emulatorAddressProblem(
				'http://floci:4566',
				answering(
					[
						'172.18.0.3',
						4,
					],
					[
						'203.0.113.7',
						4,
					],
				),
			),
		).toMatch(/resolves to 203\.0\.113\.7/)
		expect(
			await emulatorAddressProblem(
				'http://floci:4566',
				answering([
					'::ffff:8.8.8.8',
					6,
				]),
			),
		).toMatch(/not this machine/)
	})

	it('fails closed on a name that does not resolve, or resolves to nothing', async () => {
		expect(
			await emulatorAddressProblem('http://floci:4566', async () => {
				throw new Error('ENOTFOUND')
			}),
		).toMatch(/does not resolve/)
		expect(
			await emulatorAddressProblem('http://floci:4566', answering()),
		).toMatch(/resolves to nothing/)
	})
})

describe('pinning — the address checked is the address connected to (DNS rebinding)', () => {
	const PRIVATE = [
		{
			address: '172.18.0.3',
			family: 4,
		},
	]

	it('resolves a service name once and hands back what it accepted', async () => {
		const resolve = vi.fn<EmulatorHostLookup>(async () => PRIVATE)
		await expect(
			resolveEmulatorHost('http://floci:4566', resolve),
		).resolves.toEqual({
			addresses: PRIVATE,
		})
		expect(resolve).toHaveBeenCalledTimes(1)
		await expect(
			resolveEmulatorHost('http://127.0.0.1:4566', resolve),
		).resolves.toEqual({})
		expect(resolve).toHaveBeenCalledTimes(1)
	})

	it('answers the pinned host from the pin, in both lookup shapes, and refuses any other name', async () => {
		const lookup = pinnedLookup('floci', PRIVATE)
		const ask = (host: string, options: object) =>
			new Promise<{
				error: unknown
				address: unknown
				family?: number
			}>((resolve) =>
				lookup(host, options, (error, address, family) =>
					resolve({
						address,
						error,
						family,
					}),
				),
			)
		await expect(
			ask('floci', {
				all: true,
			}),
		).resolves.toEqual({
			address: PRIVATE,
			error: null,
			family: undefined,
		})
		await expect(ask('FLOCI', {})).resolves.toEqual({
			address: '172.18.0.3',
			error: null,
			family: 4,
		})
		const other = await ask('evil.example', {})
		expect(other.error).toMatchObject({
			code: 'ENOTFOUND',
		})
	})

	it('has nothing to pin for a loopback literal', () => {
		expect(
			emulatorRequestHandler('http://127.0.0.1:4566', undefined),
		).toBeUndefined()
	})

	it('sends the SDK’s request to the pinned address with the host name intact, never asking DNS', async () => {
		const seen: IncomingHttpHeaders[] = []
		const server = createServer((request, response) => {
			seen.push(request.headers)
			request.resume()
			request.on('end', () => {
				response.setHeader('content-type', 'application/x-amz-json-1.1')
				response.end(
					JSON.stringify({
						Entries: [
							{
								EventId: 'e-1',
							},
						],
						FailedEntryCount: 0,
					}),
				)
			})
		})
		await new Promise<void>((resolve) =>
			server.listen(0, '127.0.0.1', () => resolve()),
		)
		const port = (server.address() as AddressInfo).port
		// what the check accepted; afterwards the name would resolve elsewhere
		const resolve = vi.fn<EmulatorHostLookup>(async () => [
			{
				address: '127.0.0.1',
				family: 4,
			},
		])
		const endpoint = `http://zzpinned-emulator:${port}`
		const checked = await resolveEmulatorHost(endpoint, resolve)
		resolve.mockImplementation(async () => [
			{
				address: '203.0.113.7',
				family: 4,
			},
		])
		const requestHandler = emulatorRequestHandler(
			endpoint,
			checked.problem === undefined ? checked.addresses : undefined,
		)
		const client = new EventBridgeClient({
			credentials: {
				accessKeyId: 'test',
				secretAccessKey: 'test',
			},
			endpoint,
			region: 'us-east-1',
			requestHandler,
		})
		try {
			const response = await client.send(
				new PutEventsCommand({
					Entries: [
						{
							Detail: '{}',
							DetailType: 'x',
							EventBusName: 'local-acme-bus',
							Source: 'acme',
						},
					],
				}),
			)
			expect(response.FailedEntryCount).toBe(0)
		} finally {
			client.destroy()
			requestHandler?.httpAgent.destroy()
			requestHandler?.httpsAgent.destroy()
			await new Promise((done) => server.close(done))
		}
		expect(seen).toHaveLength(1)
		expect(seen[0].host).toBe(`zzpinned-emulator:${port}`)
		expect(resolve).toHaveBeenCalledTimes(1)
	})
})
