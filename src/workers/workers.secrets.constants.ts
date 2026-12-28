/**
 * What the workers stack (and `nestjs-events local`) gives a function instead
 * of its secrets, dependency-free: the infra code spells the same names the
 * runtime reads.
 */

/** The SSM path the secrets live under: `/<stage>/<project>`. */
export const SECRETS_PREFIX_ENV = 'SECRETS_PREFIX'

/** The secrets' keys, comma-separated: what the function reads under the prefix. */
export const SECRETS_NAMES_ENV = 'SECRETS_NAMES'

/**
 * The parameters' versions, in the order of the names. The runtime never
 * reads it: a secret that changed changes the function's configuration, so
 * Lambda starts it again and the new value is read.
 */
export const SECRETS_REVISION_ENV = 'SECRETS_REVISION'
