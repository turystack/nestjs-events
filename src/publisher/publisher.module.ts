import {
	type DynamicModule,
	type InjectionToken,
	Module,
	type ModuleMetadata,
	type Provider,
} from '@nestjs/common'

import { AwsAdapter } from '@/publisher/aws/index.js'
import type { PublisherAdapter } from '@/publisher/publisher.adapter.interface.js'
import { PUBLISHER_ADAPTER } from '@/publisher/publisher.constants.js'
import {
	EMULATOR_CREDENTIALS,
	emulatorEndpointProblem,
	emulatorRequestHandler,
	emulatorStageOf,
	resolveEmulatorHost,
} from '@/publisher/publisher.emulator.js'
import { PublisherService } from '@/publisher/publisher.service.js'
import {
	EVENT_BUS_ENV,
	type PublisherModuleOptions,
} from '@/publisher/publisher.types.js'

/** What {@link PublisherModule.registerAsync} takes: options read from another provider. */
export type PublisherModuleAsyncOptions = {
	imports?: ModuleMetadata['imports']
	inject?: InjectionToken[]
	useFactory: (
		...dependencies: never[]
	) => PublisherModuleOptions | Promise<PublisherModuleOptions>
}

/**
 * The emulator endpoint, normalized to its origin (what was checked is what
 * the SDK gets), with the request handler that pins the address its host
 * resolved to at boot — or an error: not an `http(s)` URL on this machine or
 * a docker service, or a service name that resolves outside a private
 * network. Pinned, a DNS answer that changes later (rebinding) is never
 * asked for.
 */
async function emulatorEndpoint(endpoint: string): Promise<{
	origin: string
	requestHandler?: ReturnType<typeof emulatorRequestHandler>
}> {
	const problem = emulatorEndpointProblem(endpoint)
	const resolved = problem ? undefined : await resolveEmulatorHost(endpoint)
	const refusal = problem ?? resolved?.problem
	if (refusal || !resolved || resolved.problem !== undefined) {
		throw new Error(
			`[events] aws.emulator ${refusal} — it names a local AWS emulator, never AWS`,
		)
	}
	const origin = new URL(endpoint).origin
	const requestHandler = emulatorRequestHandler(origin, resolved.addresses)
	return {
		origin,
		...(requestHandler && {
			requestHandler,
		}),
	}
}

/**
 * A bus of an emulator-only stage (`local-<project>-bus`, the E2E target's
 * `e2e-<project>-bus`) exists only on the emulator `nestjs-events local`
 * provisions. Publishing to it without one
 * would send every event to AWS, signed by the machine's credential chain —
 * an `.env` that kept `EVENT_BUS_NAME` and lost `AWS_ENDPOINT_URL`. Allowed
 * only when the process itself runs against an emulator (`AWS_ENDPOINT_URL`
 * a local host: a function on the emulator, which sets it), where the SDK
 * goes there on its own.
 */
function refuseLocalBusOnAws(busName: string) {
	if (emulatorStageOf(busName) === undefined) {
		return
	}
	const processEndpoint = process.env.AWS_ENDPOINT_URL
	const onEmulator =
		processEndpoint !== undefined &&
		processEndpoint !== '' &&
		emulatorEndpointProblem(processEndpoint) === undefined
	if (!onEmulator) {
		throw new Error(
			`[events] ${busName} is the local emulator's bus, but no emulator is set — pass aws.emulator (AWS_ENDPOINT_URL, e.g. http://127.0.0.1:4566). Never AWS`,
		)
	}
}

/** How long the boot waits for the emulator to answer. */
const EMULATOR_PROBE_MILLISECONDS = 5000

/**
 * What a developer runs when the local bus is not there: the emulator
 * (`docker:up`) and its resources (`infra:local`), the root scripts every
 * Turystack project has.
 */
const LOCAL_SETUP = 'run `pnpm docker:up` and `pnpm infra:local`'

/**
 * Asks the emulator for the bus before the app serves: a developer machine
 * without the emulator running, or without `nestjs-events local` having
 * created the bus, fails the boot saying what to run — not the first
 * publish, in the background, where only a log line would tell.
 *
 * @throws {Error} when the emulator does not answer in time, or answers
 * that the bus does not exist.
 */
async function probeEmulatorBus(
	client: {
		send(
			command: unknown,
			options?: {
				abortSignal?: AbortSignal
			},
		): Promise<unknown>
	},
	command: unknown,
	busName: string,
	origin: string,
): Promise<void> {
	try {
		await client.send(command, {
			abortSignal: AbortSignal.timeout(EMULATOR_PROBE_MILLISECONDS),
		})
	} catch (error) {
		const name = (
			error as
				| {
						name?: unknown
				  }
				| undefined
		)?.name
		if (name === 'ResourceNotFoundException') {
			throw new Error(
				`[events] the bus ${busName} does not exist on the local emulator at ${origin} — ${LOCAL_SETUP}`,
				{
					cause: error,
				},
			)
		}
		const reason =
			typeof name === 'string' && name !== 'Error' ? ` (${name})` : ''
		throw new Error(
			`[events] the local emulator at ${origin} does not answer${reason} — ${LOCAL_SETUP}`,
			{
				cause: error,
			},
		)
	}
}

/**
 * The bus adapter — the only transport of a running app. Refuses, before
 * the app serves, an `adapter: 'memory'` that a cast or plain JavaScript
 * still passes, a missing bus name, a `local-` or `e2e-` bus without the emulator,
 * and (on the emulator) a bus the emulator does not answer for.
 */
async function createAdapter(
	options: PublisherModuleOptions,
): Promise<PublisherAdapter> {
	const adapter = (
		options as {
			adapter?: unknown
		}
	).adapter
	if (adapter !== undefined && adapter !== 'aws') {
		throw new Error(
			`[events] adapter '${String(adapter)}' does not exist: a running app publishes to a bus — locally the emulator's (${LOCAL_SETUP}), on a stage AWS's. A test uses PublisherTestingModule from @turystack/nestjs-events/testing`,
		)
	}

	const busName = options.aws?.busName || process.env[EVENT_BUS_ENV]

	if (!busName) {
		throw new Error(
			`[events] ${EVENT_BUS_ENV} is not set — a running app always publishes to a bus. Locally: ${LOCAL_SETUP}, with ${EVENT_BUS_ENV}=local-${options.project}-bus and AWS_ENDPOINT_URL (the emulator) in the root .env. On a stage the workers stack provides it (lambda env, SSM /<stage>/${options.project}/${EVENT_BUS_ENV})`,
		)
	}

	const emulator = options.aws?.emulator
		? await emulatorEndpoint(options.aws.emulator)
		: undefined
	if (!emulator) {
		refuseLocalBusOnAws(busName)
	}

	const eventBridge = await import('@aws-sdk/client-eventbridge')

	const client = new eventBridge.EventBridgeClient({
		credentials: emulator
			? {
					...EMULATOR_CREDENTIALS,
				}
			: options.aws?.credentials,
		region: options.aws?.region,
		...(emulator && {
			endpoint: emulator.origin,
		}),
		...(emulator?.requestHandler && {
			requestHandler: emulator.requestHandler,
		}),
	})

	if (emulator) {
		await probeEmulatorBus(
			client,
			new eventBridge.DescribeEventBusCommand({
				Name: busName,
			}),
			busName,
			emulator.origin,
		)
	}

	return new AwsAdapter({
		eventBridge: {
			busName,
			client,
			source: options.source ?? options.project,
		},
	})
}

@Module({})
export class PublisherModule {
	static register(options: PublisherModuleOptions): DynamicModule {
		return {
			exports: [
				PublisherService,
			],
			global: true,
			module: PublisherModule,
			providers: PublisherModule.providers(options),
		}
	}

	/**
	 * The options read at boot from another provider — the API reads the bus
	 * and, on a developer machine, the emulator from its configuration. There
	 * is no in-memory transport to fall back to: without `EVENT_BUS_NAME` the
	 * boot fails saying what to run, and with the emulator set the boot asks
	 * it for the bus first.
	 *
	 * @example
	 * ```ts
	 * PublisherModule.registerAsync({
	 *   inject: [ConfigService],
	 *   useFactory: (configService: ConfigService) => {
	 *     const emulator = configService.get('AWS_ENDPOINT_URL')
	 *
	 *     return {
	 *       aws: {
	 *         busName: configService.get('EVENT_BUS_NAME'),
	 *         ...(emulator && { emulator, region: configService.get('AWS_REGION') }),
	 *       },
	 *       project: 'acme',
	 *     }
	 *   },
	 * })
	 * ```
	 */
	static registerAsync(options: PublisherModuleAsyncOptions): DynamicModule {
		return {
			exports: [
				PublisherService,
			],
			global: true,
			imports: options.imports ?? [],
			module: PublisherModule,
			providers: [
				{
					inject: options.inject ?? [],
					provide: PUBLISHER_ADAPTER,
					useFactory: async (...dependencies: never[]) =>
						createAdapter(await options.useFactory(...dependencies)),
				},
				PublisherService,
			],
		}
	}

	static providers(options: PublisherModuleOptions): Provider[] {
		return [
			{
				provide: PUBLISHER_ADAPTER,
				useFactory: () => createAdapter(options),
			},
			PublisherService,
		]
	}
}
