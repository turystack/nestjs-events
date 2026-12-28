/**
 * The idempotency table's names, dependency-free: the infra code (the
 * generated stack, `nestjs-events local`, and the `./local` entry a browser
 * bundle imports) reads them without pulling the runtime deduplication — and
 * `@turystack/nestjs-idempotency` behind it — into its import graph.
 */

/** The variable the workers stack injects: the stage's idempotency table. */
export const IDEMPOTENCY_TABLE_ENV = 'IDEMPOTENCY_TABLE_NAME'

/**
 * The idempotency table's partition key and TTL attribute — the shape the
 * `dynamodb` adapter of `@turystack/nestjs-idempotency` reads and writes
 * (`IDEMPOTENCY_TABLE_KEY`, `IDEMPOTENCY_TTL_ATTRIBUTE`).
 */
export const IDEMPOTENCY_TABLE_PARTITION_KEY = 'pk'
export const IDEMPOTENCY_TABLE_TTL_ATTRIBUTE = 'expires_at'

/**
 * Variável que o stack dos workers injeta em cada função: o próprio timeout,
 * em segundos inteiros. O Lambda não o expõe, e a reserva in_flight de uma
 * entrega não pode sobreviver a ele — a chave de uma tentativa que morreu no
 * timeout precisa estar livre quando a fila reentregar.
 */
export const FUNCTION_TIMEOUT_ENV = 'FUNCTION_TIMEOUT_SECONDS'

/** Timeout de uma função cujo handler não define outro (`FUNCTION_DEFAULTS`). */
export const DEFAULT_FUNCTION_TIMEOUT_SECONDS = 90
