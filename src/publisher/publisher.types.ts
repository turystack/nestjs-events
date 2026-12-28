/** AWS client settings; each defaults to the Lambda / SDK environment. */
export type PublisherAwsOptions = {
	/**
	 * The bus, when the process reads `EVENT_BUS_NAME` from its configuration
	 * rather than its environment — the API on a developer machine, where
	 * `ConfigService` reads the root `.env`, which is not `process.env`. Pass
	 * `configService.get('EVENT_BUS_NAME')`: the same variable, never a name
	 * typed twice. Defaults to `process.env.EVENT_BUS_NAME`.
	 */
	busName?: string
	credentials?: {
		accessKeyId: string
		secretAccessKey: string
	}
	/**
	 * A local AWS emulator's endpoint (`nestjs-events local`: Floci,
	 * LocalStack), e.g. `http://127.0.0.1:4566`. The client then signs with
	 * the emulator's fixed `test` keys — never the machine's credentials, and
	 * the app never spells a key — and boot fails unless the host is this
	 * machine or a docker service name. Unset on AWS.
	 */
	emulator?: string
	/** Defaults to the SDK's resolution (`AWS_REGION`, the profile). */
	region?: string
}

/**
 * Options for {@link PublisherModule.register} — what the API declares.
 *
 * The bus is not an option. The workers stack owns it, named
 * `<stage>-<project>-bus`, and hands its name to every process as
 * `EVENT_BUS_NAME` (injected into the lambdas; written to SSM for the API by
 * `turystack-infra up`).
 * A second place to type it would be a second truth that can drift.
 */
export type PublisherModuleOptions = {
	/**
	 * The transport is always the bus (EventBridge): a running app has no
	 * in-memory one. On a developer machine the bus is the emulator's
	 * (`aws.emulator`, provisioned by `nestjs-events local`); on a stage it is
	 * AWS's. Optional, and `'aws'` only — kept so a caller that spelled it
	 * still compiles. A test publishes through `PublisherTestingModule` of
	 * `@turystack/nestjs-events/testing` instead, which nothing in the
	 * environment can select.
	 */
	adapter?: 'aws'
	aws?: PublisherAwsOptions
	/** Project name, the same one the workers app declares. */
	project: string
	/**
	 * `Source` of every event this process publishes — what a handler's
	 * `trigger.sources` filters on. Defaults to `project`.
	 */
	source?: string
}

/** Env var holding the bus name, set by the workers stack. */
export const EVENT_BUS_ENV = 'EVENT_BUS_NAME'
