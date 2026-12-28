/**
 * `@turystack/nestjs-events/local`: the guard `nestjs-events local` runs
 * before it touches the emulator, for any other local tool that reads it
 * (the blueprint's Architecture page). One rule for "local": an endpoint on
 * this machine or a docker service, the emulator's `test` keys, no profile
 * or session — and a host that resolves to a private address, pinned
 * (`resolveEmulatorHost` + `emulatorRequestHandler`) so a later DNS answer
 * is never asked for.
 */
export { InfraError } from '@/infra/infra.errors.js'
export {
	LOCAL_CREDENTIALS,
	type LocalTarget,
	localTarget,
} from '@/infra/infra.local.js'
export {
	type EmulatorAddresses,
	emulatorAddressProblem,
	emulatorEndpointProblem,
	emulatorRequestHandler,
	isEmulatorHost,
	resolveEmulatorHost,
} from '@/publisher/publisher.emulator.js'
