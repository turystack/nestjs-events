import { lookup } from 'node:dns/promises'
import { Agent as HttpAgent } from 'node:http'
import { Agent as HttpsAgent } from 'node:https'
import { BlockList, isIP } from 'node:net'

/**
 * A local AWS emulator (Floci, LocalStack): where `nestjs-events local`
 * provisions and where a developer's API may publish. Shared by both, so
 * "local" means one thing.
 */

/**
 * The stage `nestjs-events local` provisions on the emulator by default:
 * `local-<project>-…` names exist only there, never on AWS.
 */
export const LOCAL_STAGE = 'local'

/**
 * The stage the local E2E target provisions on the same emulator
 * (`nestjs-events local --stage e2e`): `e2e-<project>-…`, a stack of its
 * own whose functions read the E2E database — never the developer's
 * `local` one, which reads the development database.
 */
export const E2E_STAGE = 'e2e'

/**
 * The stages that exist only on an emulator: `deploy`, `diff` and `dev`
 * refuse them, and a bus or table named for one needs the emulator.
 */
export const EMULATOR_STAGES: readonly string[] = [
	LOCAL_STAGE,
	E2E_STAGE,
]

/** The emulator-only stage a resource name belongs to (`local-…`, `e2e-…`), or undefined. */
export function emulatorStageOf(name: string): string | undefined {
	return EMULATOR_STAGES.find((stage) => name.startsWith(`${stage}-`))
}

/** The emulator's fixed keys — an emulator's, never an account's. */
export const EMULATOR_CREDENTIALS = {
	accessKeyId: 'test',
	secretAccessKey: 'test',
} as const

/** Hosts that are this machine. */
const LOOPBACK_HOSTS = new Set([
	'127.0.0.1',
	'localhost',
	'::1',
	'[::1]',
])

/**
 * A docker compose service name (`floci`): one DNS label, no dot — a name
 * with a dot can be a public host.
 */
const SERVICE_NAME = /^[a-z][a-z0-9_-]{0,62}$/

/** Whether `host` is this machine or a docker service name. */
export function isEmulatorHost(host: string): boolean {
	const lower = host.toLowerCase()
	return LOOPBACK_HOSTS.has(lower) || SERVICE_NAME.test(lower)
}

/**
 * Why `endpoint` is no emulator endpoint — not an `http(s)` URL on this
 * machine or a docker service — or `undefined` when it is one.
 */
export function emulatorEndpointProblem(endpoint: string): string | undefined {
	let url: URL
	try {
		url = new URL(endpoint)
	} catch {
		return `"${endpoint}" is not a URL`
	}
	const isHttp = url.protocol === 'http:' || url.protocol === 'https:'
	if (!isHttp) {
		return `"${endpoint}" must be http(s)://<local host>:<port>`
	}
	if (!isEmulatorHost(url.hostname)) {
		return `host "${url.hostname}" is not local — only 127.0.0.1, localhost or a docker service name (no dot)`
	}
	return undefined
}

/** How a host name resolves — `dns.lookup(host, { all: true })`, injectable in tests. */
export type EmulatorHostLookup = (host: string) => Promise<
	{
		address: string
		family: number
	}[]
>

const defaultLookup: EmulatorHostLookup = (host) =>
	lookup(host, {
		all: true,
	})

/** Loopback and private ranges: this machine, a docker network. Nothing public. */
const LOCAL_ADDRESSES = (() => {
	const list = new BlockList()
	list.addSubnet('127.0.0.0', 8, 'ipv4')
	list.addSubnet('10.0.0.0', 8, 'ipv4')
	list.addSubnet('172.16.0.0', 12, 'ipv4')
	list.addSubnet('192.168.0.0', 16, 'ipv4')
	list.addAddress('::1', 'ipv6')
	list.addSubnet('fc00::', 7, 'ipv6')
	return list
})()

function isLocalAddress(address: string, family: number) {
	const type = family === 6 ? 'ipv6' : 'ipv4'
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
	return mapped
		? LOCAL_ADDRESSES.check(mapped[1], 'ipv4')
		: LOCAL_ADDRESSES.check(address, type)
}

/** The addresses a host was resolved to once, checked, and connected to for the run. */
export type EmulatorAddresses = Awaited<ReturnType<EmulatorHostLookup>>

/**
 * The emulator's host checked once and pinned: `problem` says why it is
 * refused (see {@link emulatorAddressProblem}); otherwise `addresses` are
 * what the name resolved to — every one loopback or private — and the
 * clients connect to them only ({@link emulatorRequestHandler}), so a DNS
 * answer that changes after the check (rebinding) is never asked for. A
 * loopback literal or `localhost` has no `addresses`: no DNS to pin.
 */
export async function resolveEmulatorHost(
	endpoint: string,
	resolve: EmulatorHostLookup = defaultLookup,
): Promise<
	| {
			problem: string
	  }
	| {
			problem?: undefined
			addresses?: EmulatorAddresses
	  }
> {
	const host = new URL(endpoint).hostname.toLowerCase()
	const isLiteral = LOOPBACK_HOSTS.has(host) || isIP(host) !== 0
	if (isLiteral) {
		return {}
	}
	let addresses: EmulatorAddresses
	try {
		addresses = await resolve(host)
	} catch {
		return {
			problem: `host "${host}" does not resolve — start the emulator, or use http://127.0.0.1:<port>`,
		}
	}
	const outside = addresses.filter(
		(entry) => !isLocalAddress(entry.address, entry.family),
	)
	if (addresses.length === 0 || outside.length > 0) {
		return {
			problem: `host "${host}" resolves to ${(outside.length > 0 ? outside : addresses).map((entry) => entry.address).join(', ') || 'nothing'} — not this machine or a private (docker) network; a search domain may have completed the name. Use http://127.0.0.1:<port>`,
		}
	}
	return {
		addresses,
	}
}

/**
 * Why the emulator's host does not resolve to this machine or a private
 * (docker) network, or `undefined` when it does. Only a docker service name
 * is looked up — a loopback literal or `localhost` needs no DNS. A single
 * label is not proof of locality: the resolver appends the network's search
 * domains (`floci` → `floci.corp.example.com`, or whatever a hostile DHCP
 * pushes), and what `local` uploads — every bundle and the functions'
 * environment, the `.env` values — must never reach a public host. Fails
 * closed: a name that does not resolve is refused. A one-time check: pin
 * what it accepted with {@link resolveEmulatorHost} +
 * {@link emulatorRequestHandler}.
 */
export async function emulatorAddressProblem(
	endpoint: string,
	resolve: EmulatorHostLookup = defaultLookup,
): Promise<string | undefined> {
	return (await resolveEmulatorHost(endpoint, resolve)).problem
}

/** `net`'s lookup option: how a socket resolves the host it connects to. */
type SocketLookup = (
	hostname: string,
	options: {
		all?: boolean
		family?: number | string
	},
	callback: (
		error: NodeJS.ErrnoException | null,
		address: string | EmulatorAddresses,
		family?: number,
	) => void,
) => void

/**
 * A socket lookup that answers `host` with the pinned `addresses` and
 * refuses every other name — never the system resolver.
 */
export function pinnedLookup(
	host: string,
	addresses: EmulatorAddresses,
): SocketLookup {
	const pinnedHost = host.toLowerCase()
	return (hostname, options, callback) => {
		if (hostname.toLowerCase() !== pinnedHost || addresses.length === 0) {
			const error: NodeJS.ErrnoException = new Error(
				`${hostname} is not the emulator host checked at start (${pinnedHost}) — refused`,
			)
			error.code = 'ENOTFOUND'
			callback(error, '')
			return
		}
		const wanted =
			options.family === 4 || options.family === 'IPv4'
				? 4
				: options.family === 6 || options.family === 'IPv6'
					? 6
					: 0
		const matching = addresses.filter(
			(entry) => wanted === 0 || entry.family === wanted,
		)
		const answer = matching.length > 0 ? matching : addresses
		if (options.all) {
			callback(null, answer)
			return
		}
		callback(null, answer[0].address, answer[0].family)
	}
}

/**
 * The SDK client's `requestHandler` for an emulator whose host was resolved
 * and pinned: http and https agents whose sockets resolve the host with
 * {@link pinnedLookup}. The request still names the host (`Host` header,
 * signature, TLS name); only the address it connects to is fixed. Agents
 * are passed as instances, so the SDK never swaps in one of its own (it
 * does for an `Expect: 100-continue` request when it built the agent).
 * `undefined` when there is nothing to pin (a loopback literal,
 * `localhost`).
 */
export function emulatorRequestHandler(
	endpoint: string,
	addresses: EmulatorAddresses | undefined,
):
	| {
			httpAgent: HttpAgent
			httpsAgent: HttpsAgent
	  }
	| undefined {
	if (!addresses) {
		return undefined
	}
	const lookup = pinnedLookup(new URL(endpoint).hostname, addresses)
	return {
		httpAgent: new HttpAgent({
			keepAlive: true,
			lookup,
		} as ConstructorParameters<typeof HttpAgent>[0]),
		httpsAgent: new HttpsAgent({
			keepAlive: true,
			lookup,
		} as ConstructorParameters<typeof HttpsAgent>[0]),
	}
}
