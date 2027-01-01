# Events

Events for NestJS on one EventBridge bus. One package, one contract, and a module per role:

| Import | Role | Used by |
|---|---|---|
| `@turystack/nestjs-events` | The contract: `defineEvent(name, schema)`, `EventContract`, `EventPayload<E>`, and `encodePayload` — the wire format | `packages/events`, imported by both sides |
| `@turystack/nestjs-events/publisher` | `PublisherModule` + `PublisherService` | the API |
| `@turystack/nestjs-events/workers` | `WorkersModule`, `@Handler`, `Serverless.create`, `S3Object`, `TableChange`, infra types | the workers app |
| `@turystack/nestjs-events/infra` + bin `nestjs-events` | Generates, diffs, deploys and removes the workers' SST stack, and runs it Live (`dev`) | `apps/workers` |
| `@turystack/nestjs-events/names` | Every resource name (`awsResourceName`) — Nest-free, what the generated stack imports | `apps/workers/sst.generated.ts` |

The API publishes, the workers consume, and both import the same event constant. A renamed or reshaped event breaks the build of both sides instead of silently never firing.

## The contract

An event is declared once with `defineEvent(name, schema, options?)`, in a shared `packages/events` module (`@repo/events`) that the API and the workers app both import:

```ts
// packages/events/src/subscription-created.ts
import {
  defineEvent,
  type EventPayload,
  eventIdentifierSchema,
} from '@turystack/nestjs-events'
import { PrefixedIdSchema } from '@turystack/fields'
import { z } from 'zod'

export const SubscriptionCreated = defineEvent(
  'subscription.created', // → EventBridge DetailType
  z.object({
    identifier: eventIdentifierSchema, // the fact's, never a fresh id (EVT-7)
    plan: z.string().default('free'),
    subscription_id: PrefixedIdSchema('sub'),
  }),
  { identifier: (fact) => [fact.subscription_id] }, // joined by eventIdentifier
)

export type SubscriptionCreated = EventPayload<typeof SubscriptionCreated>
```

| Export | Kind | Description |
|---|---|---|
| `defineEvent(name, schema, options?)` | function | Returns a frozen `{ name, schema, identifier? }`; throws on an empty name. `options.identifier` derives the payload's `identifier` from the fact |
| `PublishInput<E>` | type | What `publish` takes: `z.input` of the schema, where `actor`, `occurred_at` and a declared `identifier` may be left out |
| `EventTooLargeError`, `EVENT_MAX_BYTES` | class, const | Thrown by `publish` for an event the bus would refuse for its size (1 000 000 bytes) |
| `EventContract<N, S>` | type | `Readonly<{ name: N; schema: S }>` |
| `EventPayload<E>` | type | `z.infer<E['schema']>`, the payload a handler receives |
| `encodePayload(data, meta?)` | function | The exact string the publisher sends: `data` in the current envelope, superjson-serialized. `meta` is the correlation id (a string, as before) or `{ correlationId?, actor?, publishedAt? }`. A test that builds a delivery by hand uses it, so it follows the next envelope version instead of pinning a `version` |
| `EnvelopeActor`, `ActorKind`, `ACTOR_KINDS` | types, const | The actor block: `{ actor_kind, actor_user_id, session_id, client, ip_address, user_agent }`, `actor_kind` one of `user`, `operator`, `system`, `provider` |
| `actorOfContext(context)` | function | The one mapping from an operation's context to the block — the publisher's, and `@turystack/nestjs-audit`'s `auditActor()` |
| `readEnvelopeActor(value)` | function | The block as it arrived, or `undefined` when it is malformed or inconsistent |
| `SYSTEM_ACTOR` | const | The block of no person: `system`, every other field `null` |

### The wire format

One file encodes and decodes, so the publisher and the workers cannot drift apart. The payload is serialized with `superjson` (Dates, bigints, Maps and Sets survive) and wrapped in an envelope that carries the correlation id of the operation that published:

```json
{
  "turystack": {
    "version": 2,
    "correlation_id": "...",
    "actor": { "actor_kind": "user", "actor_user_id": "usr_…", "session_id": "ses_…", "client": "console", "ip_address": "189.40.12.80", "user_agent": "Mozilla/5.0 …" },
    "published_at": "2026-09-24T16:02:08.000Z"
  },
  "data": { }
}
```

**The actor block** rides beside the correlation id: who acted in the operation that published, read by the publisher off the operation's context (`@turystack/nestjs-context`) — never written by the caller, so a payload can never name someone else. Every field is present, `null` when it does not apply:

| The context holds | `actor_kind` | The person's fields |
|---|---|---|
| `provider` (a webhook declared it: `contextService.set({ provider: 'stripe' })`) | `provider` | all `null` |
| an authenticated actor with `kind: 'operator'` (a session on an `operator` audience of `@turystack/nestjs-access`) | `operator` | `actor_user_id`, `session_id`, `client`, `ip_address`, `user_agent` from the context |
| any other authenticated actor | `user` | the same |
| no actor — a consumer, a job, a scheduler, a script | `system` | all `null` |

A write derived from another — a consumer's, a scheduler's — has no actor of its own: it is `system`, and ties back to the person's action by the correlation id, which the worker restores in the handler's context (it never restores the actor). `published_at` is the instant `publish()` ran, by the producer's clock. A refused block reaches every handler as `actor_rejected: true` in the envelope (an `{ allEvents }` one reads it on the event), so it can say so instead of writing the action as the system's in silence.

**A request that is not signed in** — a password reset by a mailed token, a sign-up through an invitation — has no actor in its context, so what it publishes is `system`, without address or agent, unless the use-case puts the person it just authenticated in the context first (`contextService.setActor(...)`). Both are optional and additive: the envelope stays version 2, an envelope without them decodes as before, and an older worker ignores them. An app without `@turystack/nestjs-context` publishes no block; a consumer reads that as `system`. A malformed or inconsistent block (a `system` with a person, a person without an id) is dropped on read.

**The mark of a test** rides there too: what is published inside a test (`runInTest` of `@turystack/nestjs-context`) carries `test: { run_id? }`, and the worker runs that record inside the same test. The handler then reads and writes the test's rows, and what it publishes is marked in turn. A `dynamodb-stream` record takes the mark from the item's `is_test`. What the handler invoker sends is always a test's; pass `run_id` to name the run. A real schedule carries no mark, so it never touches a test row.

Every key of the envelope is snake_case, like every key on the wire. `version` is `2` since the keys became snake_case, and a worker reads only the version it was built with: an envelope of any other `version` is a failed record (retried, then the DLQ) whose error names both versions — publish and consume with the same package. The workers unwrap both layers before `execute` sees the payload. EventBridge has no metadata field that survives to every target, so the id rides inside the payload. A payload the publisher did not write — a schedule's — passes through untouched.

## Publishing — the API

```ts
// apps/api/src/app.module.ts
import { PublisherModule } from '@turystack/nestjs-events/publisher'

@Module({
  imports: [
    PublisherModule.register({ adapter: 'aws', project: 'acme' }),
  ],
})
class AppModule {}
```

Register it **once** in the app root. Registration is global: domain services in monorepo libs inject `PublisherService` without importing anything.

| Option | Type | Required | Description |
|---|---|---|---|
| `adapter` | `'aws'` | No | The bus (EventBridge, `PutEvents`) is the only transport of a running app — kept optional for callers that spell it. Anything else (`'memory'`) fails the boot. Tests use `PublisherTestingModule` (below) |
| `project` | `string` | Yes | The project name, the same one the workers app declares |
| `source` | `string` | No | `Source` of every event this process publishes — what `trigger.sources` filters on. Defaults to `project` |
| `aws.region` | `string` | No | Defaults to the SDK's resolution (`AWS_REGION`, the profile) |
| `aws.credentials` | `{ accessKeyId, secretAccessKey }` | No | Defaults to the SDK's provider chain |
| `aws.busName` | `string` | No | `EVENT_BUS_NAME` read through the configuration, for a process whose `ConfigService` reads a `.env` that is not `process.env` (the API on a developer machine). Defaults to `process.env.EVENT_BUS_NAME` |
| `aws.emulator` | `string` | No | A local AWS emulator's endpoint (`nestjs-events local`), e.g. `http://127.0.0.1:4566`: the client signs with the emulator's fixed `test` keys — never the machine's credentials, and the app spells no key — and boot fails unless the host is this machine or a docker service name that resolves to a private (docker) network; the SDK gets the checked origin. Unset on AWS. A bus of the `local` stage (`local-<project>-bus`) without an emulator fails boot too — it exists only on the emulator — unless the process itself runs on one (`AWS_ENDPOINT_URL` a local host, as a function on Floci has) |

**The bus is not an option.** The workers stack owns it, named `<stage>-<project>-bus`, and hands its name to every process as `EVENT_BUS_NAME`: injected into the lambdas, and, for the API, read from SSM at `/<stage>/<project>/EVENT_BUS_NAME`, which `turystack-infra up` writes when `infra/infra.ts` declares `workers()`. Boot fails when `EVENT_BUS_NAME` is not set — an unset bus would publish to nowhere. Where `ConfigService` reads it from a `.env` file rather than the process environment, pass it as `aws.busName: configService.get('EVENT_BUS_NAME')` — the same variable, never a name typed twice.

**No in-memory transport in a running app.** Local development runs on the emulator `nestjs-events local` provisioned (Floci); a deployed stage on AWS. The API reads both from its configuration:

```ts
PublisherModule.registerAsync({
  inject: [ConfigService],
  useFactory: (configService: ConfigService) => {
    const emulator = configService.get('AWS_ENDPOINT_URL') // declared by the app, local only

    return {
      aws: {
        busName: configService.get('EVENT_BUS_NAME'),
        ...(emulator && {
          emulator, // signed with the emulator's keys; a non-local host fails the boot
          region: configService.get('AWS_REGION'),
        }),
      },
      project: 'acme',
    }
  },
})
```

The boot fails, saying what to run (`pnpm docker:up` and `pnpm infra:local`), when:

- `EVENT_BUS_NAME` is not set;
- the bus is the `local` stage's (`local-<project>-bus`) and no emulator is set — it would reach AWS;
- the emulator is set and does not answer `DescribeEventBus` for the bus within 5 s — the emulator is down, or `infra:local` never created the bus. Only the emulator is asked; on AWS nothing is sent before the first publish.

### `publish(event, data)` — fire and forget

`publish(event, data)` is the only form.

- `data` is typed as the schema's **input** (`z.input`), so fields with a default may be omitted.
- `publish` runs `event.schema.parse(data)` **synchronously** and **throws** on invalid data. Nothing has been sent at that point: a malformed event is a bug in the request that produced it, so that is where it surfaces.
- **Only what the schema declares goes out**, at any depth: pass the whole row or entity, and a field the event does not declare never leaves. What an `{ allEvents }` handler reads is therefore the declared payload. A `z.looseObject` and the input of a `z.preprocess` are sent as given: nothing says which of their fields are declared.
- **What the publisher knows may be left out.** A field the schema requires and the caller omits is filled: `actor` (`{ kind, user_id, session_id, client, ip_address, user_agent }`, the ones the schema declares, from the operation's context), `occurred_at` (now, by the app's `ClockService`, so a `fixedClock` fixes it) and, when the event declares how, `identifier`. A field passed is never replaced: a webhook passes the `occurred_at` the provider states. An **optional** field is never filled, except the `identifier` of an event that declares how to build it. In a union, the option the given values fit decides what is missing.
- The payload's `actor` is a contract with the event's readers, not the envelope's block below: there `user_agent` is `null` and a provider is `system`; the envelope carries both.
- **Too large, it throws in the request**, before the commit (`EventTooLargeError`): the bus takes 1 MiB, and an outbox row it refuses would be resent in vain.
- The parse only validates. The values that go out are the caller's. The consumer parses the same schema on arrival, so defaults and transforms apply exactly once there; sending the output would run a transform twice (`z.string().transform(Number)` would then receive a number).
- A `PutEvents` entry that EventBridge refuses (a 200 response with `FailedEntryCount`) counts as a failed delivery and is logged.
- After that it is fire-and-forget: `publish` returns `void`, delivery happens in the background, and delivery failures are logged, never thrown.

```ts
import { InjectRepository, type Repository } from '@turystack/nestjs-database'
import { PublisherService } from '@turystack/nestjs-events/publisher'
import { SubscriptionCreated } from '@repo/events'

@Injectable()
class CreateSubscriptionUseCase {
  constructor(
    @InjectRepository('subscription')
    private readonly subscription: Repository<'subscription'>,
    private readonly publisher: PublisherService,
  ) {}

  async execute(input: CreateSubscriptionInput) {
    const subscription = await this.subscription.insert(input)

    this.publisher.publish(SubscriptionCreated, subscription)

    return subscription
  }
}
```

### The identifier is the fact's

`identifier` is built from the fact the event announces: once, in the event's
`identifier` option, or by the use-case when it depends on more than the
payload. Both go through `eventIdentifier(...parts)` and validated by `eventIdentifierSchema` — never
`generateId()`, `uuidv7()`, `randomUUID()`, `Date.now()` or `new Date()` at publish time
(`EVT-7`): a retried operation then publishes the same fact under the same
identifier, and the outbox and every consumer see one. A creation is the row
id; an update or a removal is the row id plus the `updated_at` the write
returned (the repository stamps it strictly increasing per row, so each write
is its own fact); a one-time transition is the row id plus the transition.
The `identifier` names the fact — a consumer reads the record's id from its own
field, never from the `identifier`.

### An update publishes its changes, or nothing

An `*_updated` event carries `changes`, each field with `before` and `after`,
taken from the entity (`@turystack/entity`). Whether to publish is the
caller's decision, not the publisher's: the use-case guards the write with
`isDirty()` and takes `changes` from `changes()`, so a request that changes
nothing writes nothing and publishes nothing (`EVT-13`). `publish` never
inspects `changes`; the rule is enforced by the `updated-event-from-entity-changes`
gate of `@turystack/proof-mode-gates`.

```ts
role.rename(input.name)

const dirty = role.isDirty()

if (!dirty) {
  return role
}

const changes = role.changes()
const saved = await this.roleRepository.update(role)

this.publisherService.publish(RoleUpdated, {
  ...saved,
  changes,
  identifier: eventIdentifier(saved.role_id, saved.updated_at),
})
```

### Publish after the commit

An event published inside a transaction announces a write that may still roll back. `publish` handles it: called inside a `@Transactional()` method (`@turystack/nestjs-database`, an optional peer resolved at boot), it waits for the **outermost** commit — an orchestrator over several use-cases publishes nothing until its own transaction commits — and is dropped when that transaction rolls back. Outside any transaction it goes at once. A use-case publishes right after its write, where the fact belongs, and never schedules it by hand.

```ts
await this.subscriptionRepository.insert(subscription)
this.publisherService.publish(SubscriptionCreated, payload) // leaves after the commit
```

### The outbox — at least once, effectively once

On a bus with a PostgreSQL `DatabaseModule`, an event published inside a transaction is not only deferred: it is written to the outbox, `outbox_event`, **in that same transaction**, right before its commit — it exists exactly when the write it announces does. Right after the outermost commit the publisher sends it (the payload already encoded, so a resend is byte for byte the same) and marks it sent. A process that dies between the commit and the send leaves the row unsent, and the **relay** resends it: a `schedule` handler this package ships whole and the workers stack deploys on its own (`RelayEventOutboxHandler`, `<stage>-<project>-obx-relay-event-outbox-fn`, every minute), which claims rows unsent for 60 s (`UPDATE … WHERE id IN (SELECT … FOR UPDATE SKIP LOCKED) RETURNING`, a 120 s lease, 100 per claim, 40 s per run), sends them, marks them sent or records the error, and deletes rows sent more than 3 days ago (1000 per run).

- **The project writes one line**: `...eventOutboxTables(schema)` (`@turystack/nestjs-events/outbox`) in `defineDatabaseSchema`, and the migration its drizzle flow generates. An app with a PostgreSQL schema without the table **does not boot** — losing events silently is not an option.
- **The row's own id is `obx_…`.** `outbox_event_id` is a prefixed id (`schema.id('obx')`, `text COLLATE "C"`, time-ordered) the outbox makes when it writes the row — `obx` is reserved for this table by `@turystack/nestjs-database`, so no project table may claim it. It is the row's key and nothing else: it is never the event's `identifier`.
- **A fact is written once.** `(name, identifier)` is unique: the same fact published again — a retried operation — is not inserted twice, and is not sent again. The `identifier` is derived from the fact (`EVT-7`), by the event or the use-case; this package never invents one.
- **Every event, no list.** Outside a transaction an event is sent at once, as before; the test transport (`PublisherTestingModule`) and a DynamoDB database keep the after-commit send (no outbox).
- **The rare duplicate** — a send the bus took but the mark missed, a send slower than the relay's wait — reaches the consumer twice, with the same name and `identifier`; every consumer deduplicates it (*Deduplication*, below). At least once, deduplicated.
- **Where "once" stops.** An event with no `identifier` is neither unique in the outbox nor keyed by the fact at the consumer (the bus event id differs between the first send and a resend), so a resend runs again — the `identifier` is what makes it once (`EVT-7`). A consumer that crashes after its effect and before recording it runs it again after the claim frees. A repeated publish of a fact is refused by the outbox only while its row is kept (3 days); the consumer remembers it 7 days. Outside a transaction, and on a DynamoDB database, a crash between the write and the send still loses the event.
- **A row that keeps failing** is resent at most 10 times (`attempts`), then parked: no longer claimed, kept with `last_error`, and logged by every relay run (`parked`) until a person fixes it and resets `attempts`.
- **The relay must be deployable.** `generate`, `deploy` and `local` warn when the workers' config schema, or the root `.env` of the machine, names `DATABASE_URL` but the workers app cannot plan the relay (no `@turystack/nestjs-database` or `pg`).

### flush

`await publisher.flush()` awaits everything still in flight. **App code never calls it**: `Serverless.create` flushes before the lambda freezes, and the service flushes itself on application shutdown. A library that sends something else without waiting hands its promise to `publisher.track(work)`, and `flush` waits for it too.

### In unit and integration tests — `PublisherTestingModule`

```ts
import {
  PublisherTestingModule,
  publishedEvents,
} from '@turystack/nestjs-events/testing'

// a use-case test, an API integration test
PublisherTestingModule.register({ project: 'acme' })

const published = publishedEvents(app) // a Nest app, TestingModule or ModuleRef
beforeEach(() => published.clear())

await signUp.execute(input)
expect(published.names()).toEqual(['iam.user_signed_up'])         // which, in order
expect(published.of(UserSignedUp)).toEqual([expect.objectContaining({ identifier: eventIdentifier(user.user_id) })])
```

- Only a test file imports it, by name: nothing in the environment selects it, and a running app has no way to fall back to it.
- It **records** every publication and hands it to the **in-process receivers** registered for its name (`publisherService.receiveLocally(names, receiver)` — the notification worker of `@turystack/nestjs-notifications` registers itself), so a test runs the flow without a bus. With no receiver it only records. Nothing is sent twice. `EVENT_BUS_NAME` is not needed.
- `publish` still parses the schema first and throws on invalid data; a refused publish records nothing.
- Each record is a superjson round trip taken at publish time (`{ name, data, correlationId? }`): a `Date` stays a `Date`, a later change to the caller's object does not rewrite it.
- `publishedEvents(app)`: `all()`, `names()`, `of(event)`, `count(event)`, `clear()`. It throws on an app that publishes to a bus.
- A workers test of a handler that publishes registers `WorkersModule` and overrides `PUBLISHER_ADAPTER` with `new MemoryPublisherAdapter()` (both from `/testing` and `/publisher`).
- **A unit test proves the call** — the right event, the right payload, the right order. **The emulator proves the async path** on a developer machine and in the local E2E target (bus → rule → queue → handler, `pnpm infra:local`), and **a deployed stage** proves it on AWS: E2E Smoke after each deploy, E2E Full in the Nightly.

### Who consumes an event

On a stage, nothing in the publishing process does. Every event reaches the bus, and what runs in response is a workers handler — a rule straight to a lambda, or through a queue the stack provisions behind the rule. There is no direct-to-queue publish, and on a stage no in-process listener (`receiveLocally` exists only on the test transport): a reaction inside the publisher would share its deploy, its scaling and its failure mode (`ARC-TOP-1`), and a lambda freezes after responding, so an in-process subscriber dies mid-work (`ARC-TOP-5`).

## Workers — the handlers

The workers app (`apps/workers`) holds one lambda per handler. Its config lives in one module that every handler imports — the infra CLI reads it, and it must be the same in every handler:

```ts
// apps/workers/src/workers.module.ts — imported by every handler
import { WorkersModule } from '@turystack/nestjs-events/workers'

export const AcmeWorkersModule = WorkersModule.register({
  adapter: 'aws',
  project: 'acme',
  infra: { bucket: 'files' },
})
```

```ts
// apps/workers/src/subscriptions/invoice.handler.ts — one file per lambda
import { Module } from '@nestjs/common'
import type { EventPayload } from '@turystack/nestjs-events'
import { Handler, Serverless } from '@turystack/nestjs-events/workers'

import { SubscriptionCreated } from '@repo/events'
import { AcmeWorkersModule } from '../workers.module'

// EventBridge sources take { event }: its schema validates every record, its
// name is the bus rule. The decorator checks execute against the schema.
@Handler('eventbridge-sqs', { event: SubscriptionCreated }, {
  queue: { maxConcurrency: 5, maxReceive: 4 },
  function: { timeout: '1 minute', concurrency: { reserved: 5 } },
})
class SendInvoiceHandler {
  constructor(private readonly sendInvoice: SendInvoiceUseCase) {} // monorepo lib

  async execute(event: EventPayload<typeof SubscriptionCreated>) {
    await this.sendInvoice.execute(event.subscription_id)
  }
}

@Module({
  imports: [
    AcmeWorkersModule,
    // global lib modules: cache, logger, database...
  ],
  providers: [SendInvoiceHandler],
})
class HandlerModule {}

export const handler = Serverless.create(HandlerModule)
```

### `WorkersModule.register` options

| Option | Default | Notes |
|---|---|---|
| `adapter` | `'aws'` | Optional; the bus is the only transport. A test overrides `PUBLISHER_ADAPTER` |
| `project` | — | Prefixes every resource and SSM path with the stage: `<stage>-<project>-…`. At most 16 lowercase letters, digits and single `-` |
| `source` | `project` | `Source` of the events a handler publishes |
| `aws.region` / `aws.credentials` | SDK defaults | The publisher's EventBridge client |
| `infra.bucket` | unset | The project bucket: `<stage>-<project>-<bucket>-<hash6>-bucket`. Omit it and no bucket is created |
| `infra.role` | `false` | Every function runs as the role `workers()` of `@turystack/infra` creates (SSM `WORKERS_ROLE_ARN`). See *The one role* |
| `infra.vpc` | `false` | Every function joins the network `workers()` of `@turystack/infra` creates (SSM `WORKERS_VPC_SUBNETS`, `WORKERS_VPC_SECURITY_GROUPS`) |

The bus is not an option: it is always `<stage>-<project>-bus`.

- **`WorkersModule` also provides the publisher.** A handler that reacts to one event and publishes another injects `PublisherService` directly, with the same `EVENT_BUS_NAME` the stack injects.
- **`project` and `infra` are read at deploy.** The CLI imports the compiled handlers and reads them from `register`; the runtime ignores `infra`.
- **One config for the whole app.** Every handler must register the same `project` and `infra`, or `generate` fails with *"WorkersModule.register differs between handlers"*. Declare it once in `workers.module.ts`.
- `project` and `bucket` are lowercase letters, digits and `-`, starting with a letter — they go into resource names, and the bucket's is global DNS.

### Sources

The lambda is a wrapper around a single handler. The adapter recognizes the raw event, unwraps the delivery envelopes, and hands the handler the original payload as typed records. **Every handler goes through EventBridge** except `dynamodb-stream`, and each of the five sources gets generated infrastructure:

| Source | Wiring | What the handler receives |
|---|---|---|
| `eventbridge` | project bus rule → function | The event `detail` |
| `eventbridge-sqs` | project bus rule → handler queue → function | The event `detail` (SQS and EventBridge envelopes unwrapped); with `{ events }`, `{ name, data }`; with `{ allEvents: true }`, a `DeliveredEvent` |
| `s3` | file saved under a path of the project bucket → default bus rule → handler queue → function | `S3Object` — `{ bucket, key, size, eTag }` per file |
| `schedule` | EventBridge Scheduler → function | The scheduled `detail` (the trigger's `payload`) |
| `dynamodb-stream` | DynamoDB table stream → event source mapping → function | `TableChange` per write — see below |

**`eventbridge` is the default**, for most events of a system. `eventbridge-sqs` is chosen for a reason:

- a strong guarantee of processing — money, or an effect nobody would notice missing;
- fine control of retry — `queue.maxReceive` attempts, `queue.visibilityTimeout` apart; the bus gives 3 attempts in a few minutes;
- isolation — one backlog never slows another; `queue.maxConcurrency` caps the calls to a provider;
- high and steady throughput — a burst absorbed, records worked in batches of `queue.batchSize`.

What fails for good reaches the handler's DLQ either way. A queue is polled all day, empty or not — about 20 thousand billed requests — and the bus costs nothing while nothing happens.

The source is detected from the event at runtime: a direct EventBridge event is `eventbridge` (or `schedule` when it comes from `aws.scheduler` / `aws.events`); an SQS record holding an EventBridge envelope is `eventbridge-sqs` (or `s3` when the envelope comes from `aws.s3`); a batch of `aws:dynamodb` records is `dynamodb-stream`. The `@Handler` union is typed by the adapter through the `ServerlessSourceMap` registry.

> **Deprecated: the uppercase names.** `'EVENTBRIDGE'`, `'EVENTBRIDGE-SQS'`, `'S3'`, `'SCHEDULE'` and `'DYNAMODB-STREAM'` are still accepted by `@Handler` (with the same options and third argument) and by `createHandlerInvoker`'s `source`. `@Handler` stores the lowercase name, so the metadata, the handler's runtime and the stack `generate` renders are identical whichever spelling the class used. Write the lowercase names: the uppercase ones are typed `@deprecated` (`LegacyAwsEventSource`) and go away in the next major.

A queue only exists behind a rule. A queue body that is not an EventBridge envelope did not come from the rule: the record is marked failed without reaching the handler, so it is retried and lands in the DLQ. Unrecognized events are logged and skipped.

### Handler rules

- **The envelope is the second argument.** `execute(event, { actor, correlation_id, published_at })`: who acted, in which operation and when, for every handler, each absent when the publisher sent none. Empty for a source that is no event of the bus. Type `EventEnvelope`.
- **`{ event }` — one event, its payload.** `execute` receives the payload parsed by the event's schema. An event can have any number of handlers — each gets its own bus rule, queue and DLQ.
- **`{ events: [A, B] }` — several events, one queue.** One rule whose pattern lists every `detail-type` → one queue → one function. `execute` receives `{ name, data }`: `name` is the event's `detail-type`, `data` the payload **parsed by that event's schema** (`z.output`) — the handler parses nothing, and a transform runs once, in the factory. A record that fails the schema, or whose `name` is none of the handler's, is a failed record (retried, then the DLQ). The type is `ReceivedEvent<typeof A | typeof B>`, a union discriminated by `name`. At least one event, each name once, and never with `{ event }`.

```ts
@Handler('eventbridge-sqs', { events: [UserSignedUp, CodeRequested] })
class SendEmailHandler {
  async execute(event: ReceivedEvent<typeof UserSignedUp | typeof CodeRequested>) {
    // event.name === 'iam.user_signed_up' → event.data is UserSignedUp's parsed payload
  }
}
```
- **`{ allEvents: true }` — every event of the project, one queue.** One rule matching the bus by `source` alone — the project (the publisher's default `source`), or `trigger.sources` — so every event the project publishes reaches one queue and one function: a consumer of the whole stream, as the audit trail of `@turystack/nestjs-audit`. `execute` receives a `DeliveredEvent`: `{ name, data, correlation_id?, actor?, published_at? }` — the payload exactly as published (no schema is known here, nothing is checked) and what its envelope carried. The handler decides by `name` what it handles; an event it does not know is its to skip, not a failure. Alone: never with `{ event }` or `{ events }`.

```ts
@Handler('eventbridge-sqs', { allEvents: true }, { queue: { maxReceive: 5 } })
class RecordAuditEventHandler {
  async execute(event: DeliveredEvent) {
    // event.name, event.data, event.actor?.actor_kind, event.correlation_id
  }
}
```
- **`where` — filter on the payload.** Beside `{ event }` or `{ events }`, `where: { intent: ['shipping_label'] }` keeps only the events whose payload matches: a list of values, `{ 'anything-but': [...] }` or `{ exists }`, typed against the event's schema (with `{ events }`, only a field every event has); never a field with a default, nor `exists` or `null` on an optional field — the rule sees the payload as published, the handler as parsed. A skipped record logs `metric: "nestjs_events.where_skipped"`, for an alarm. It is written into the bus rule under `detail.json.data.<field>`, so EventBridge drops the rest; a record that reaches the function without matching (a redrive, a direct invocation) is skipped with a `warn`, not handled and not failed. Never with `{ allEvents }`. See the README, *Filtering on content*.
- `s3` and `schedule` take an optional `{ schema }` instead, and need the third argument — their trigger lives there.
- `Serverless.create` is synchronous — no top-level await. The app context boots lazily on the first invocation (cold start) and is cached for warm invocations.
- Exactly one `@Handler()` class must be registered — more or less than one throws on the first invocation.
- Every record body is validated with the event's (or the given) Zod schema before `execute`; invalid records count as failures.
- Each record runs in its own context scope (with `@turystack/nestjs-context`), inheriting the correlation id the publisher sent — and no actor: what the handler publishes carries the `system` block and that correlation id.
- **SQS-delivered sources** (`eventbridge-sqs`, `s3`) report failed records as `batchItemFailures`, so only they are redelivered; after `queue.maxReceive` deliveries a record moves to the DLQ.
- **`dynamodb-stream`** reports the first failed record's `SequenceNumber` as `batchItemFailures` and stops there: the shard is redelivered from that record, so running the later ones would apply a newer change of a key before an older one. Later records on that shard wait until its retries run out (3, then the on-failure queue).
- **Direct sources** (`eventbridge`, `schedule`) make the invocation throw when any record fails. Lambda retries it twice, then the event goes to the handler's DLQ. Delivery is at least once: a retried record runs again, and so do the publishes it made — handlers must be idempotent.
- The wrapper awaits `publisher.flush()` after processing, so pending publishes are delivered before the lambda freezes.

### Deduplication

Every record runs once per key, before `execute` sees it — no code in the handler. The key is the handler's function name (`AWS_LAMBDA_FUNCTION_NAME`; the class name outside Lambda — a bundler may rename a class) plus `<event name>:<identifier>` for a published event (the bus's event id when the payload has no `identifier`), `schedule:<execution id>`, `dynamodb-stream:<table>:<sequence number>`, `s3:<event id>`. The keys live in the stage's idempotency table (`<stage>-<project>-idempotency-table`, `IDEMPOTENCY_TABLE_NAME`) through `@turystack/nestjs-idempotency` (`dynamodb` adapter): a claim leased for the invocation's remaining time plus 5 s, never past the function's own timeout (`FUNCTION_TIMEOUT_SECONDS`, which the stack and `nestjs-events local` inject into each function; with no usable context, that timeout, or 90 s) — a crashed attempt's key frees just after its deadline, long before the queue's visibility timeout (6×) redelivers it, even on a runtime that reports a wrong deadline, released on a failure (the retry runs), remembered 7 days on success. A redelivery that arrives before a crashed attempt's key frees — a stream's prompt retry, an async retry of a long function that crashed early — fails as in flight, and its source retries it or parks it in the DLQ. A duplicate is logged (`Duplicate delivery skipped`, with the key in full) and counts as a success; a duplicate still in flight elsewhere fails its record, retried after it. A test runner (`VITEST`, `NODE_ENV=test`) deduplicates in memory; anywhere else a function without `IDEMPOTENCY_TABLE_NAME` does not boot. The workers app installs `@turystack/nestjs-idempotency` and `@aws-sdk/client-dynamodb`.

Off only with its reason, which the metadata keeps — an empty one throws:

```ts
@Handler('eventbridge-sqs', {
  deduplication: { disabled: 'writes absolute state keyed by the row' },
  event: OrderUpdated,
})
```

### s3 — files saved in the project bucket

```ts
import { type S3Object, Handler } from '@turystack/nestjs-events/workers'

@Handler('s3', {}, {
  trigger: { path: 'avatars/', suffix: '.png', events: ['Object Created'] },
  queue: { maxReceive: 5 },
  function: { memory: '1 GB' },
})
class ResizeAvatarHandler {
  async execute(file: S3Object) {
    // file.bucket, file.key ('avatars/u1.png'), file.size, file.eTag
  }
}
```

| `trigger` | Default | Notes |
|---|---|---|
| `path` | — | Key prefix inside the project bucket, e.g. `'avatars/'` — not empty, no leading `/` |
| `suffix` | unset | Key suffix, e.g. `'.png'` |
| `events` | `['Object Created']` | Also `'Object Deleted'` |

- An `s3` handler needs `infra.bucket` in `WorkersModule.register` — it only listens to the project bucket.
- S3 publishes only to the account's **default** bus, so these rules live there, filtered by the stage's bucket name: two stages never see each other's files.
- The key arrives decoded (EventBridge does not URL-encode it).
- There is no `defineEvent` contract for `s3`: the producer is S3, not our code. Pass `{ schema }` to validate the `S3Object` if you want.

### dynamodb-stream — changes to a DynamoDB table

```ts
import { Handler, type TableChange } from '@turystack/nestjs-events/workers'

import { tables } from '@repo/database' // materializeDynamoSchema(...)

@Handler('dynamodb-stream', { table: tables.order }, {
  changes: ['created', 'updated'], // the mapping's filter: the rest never invokes
})
class IndexOrderHandler {
  execute = async (change: TableChange<Order>) => {
    switch (change.type) {
      case 'created': return index(change.after)
      case 'updated': return change.changed.includes('name') ? index(change.after) : undefined
      case 'deleted': return unindex(change.key, change.reason) // 'removed' | 'expired'
    }
  }
}
```

| `TableChange` | Fields |
|---|---|
| `created` | `key`, `after`, `at`, `sequence` |
| `updated` | `key`, `before`, `after`, `changed` (declared fields that changed), `at`, `sequence` |
| `deleted` | `key`, `before`, `reason` — `'expired'` for a TTL delete, `'removed'` for the app's, `at`, `sequence` |

- `table` is the `@turystack/nestjs-database` DynamoDB definition. The decorator infers `TableChange` from it and checks `execute`.
- `before` / `after` are plain values: only the declared attributes and the key are decoded and checked; undeclared ones are dropped unread. A number a JavaScript number cannot hold exactly fails the record.
- A failed record does not fail the batch, but it stops it: the records after it on that shard wait until its retries run out.
- A `MODIFY` that changed no declared field never reaches the handler.
- Delivery is at least once: make the handler idempotent; `sequence` is the natural key.
- At most **2 handlers per table**: AWS recommends at most two consumers per stream. `generate` fails on a third: keep one relay handler that publishes each change with `PublisherService` inside `IdempotencyService.run(change.sequence, …)`, so a redelivered record does not publish twice, and react to it with `eventbridge` handlers.
- The mapping starts at `LATEST`: records written before it exists are never delivered.
- The table must stream `NEW_AND_OLD_IMAGES`.
- Besides the `changes` filter, only `batchSize` and `function` can be overridden; the rest of the mapping is fixed (see below).

## Infrastructure — generated SST

The third `@Handler` argument is deploy-only: it never changes runtime behaviour. The `nestjs-events` CLI reads it from every handler, together with `project` and `infra` from `WorkersModule.register`, and writes the SST code for the workers app.

| Source | Generated |
|---|---|
| `eventbridge-sqs` | project bus rule → own queue + DLQ (14-day retention) → function, partial batch responses |
| `eventbridge` | project bus rule → function; after Lambda's 2 async retries a failed event goes to its own DLQ |
| `s3` | default bus rule (`aws.s3`, the stage's bucket, `path`/`suffix`) → own queue + DLQ → function, partial batch responses |
| `schedule` | EventBridge Scheduler (`aws.scheduler.Schedule`, as the one workers role) → function; same 2 retries, then its DLQ |
| `dynamodb-stream` | event source mapping on the stream in SSM `STREAM_<TABLE>` → function; `LATEST`, window 0, partial batch responses, bisect on error, 3 retries, records older than 1 hour dropped, parallelization 1, failures to its own on-failure queue |

Every DLQ keeps messages 14 days and is **retained**: it stays in AWS when its resource leaves the stack. Queues are retained the same way — SST's `removal: 'retain'` covers buckets and tables, not SQS. Renaming a handler class renames its resources, so the old queue and DLQ are left behind with their messages: drain or delete them by hand.

```ts
@Handler('eventbridge', { event: SubscriptionCreated }, {
  trigger: { sources: ['billing-api'] }, // optional Source filter
})

@Handler('schedule', { schema }, {
  trigger: { schedule: 'cron(0 3 * * ? *)', timezone: 'America/Sao_Paulo', payload: { kind: 'nightly' } },
  function: { timeout: '5 minutes' },
})
```

| Setting | Default | Notes |
|---|---|---|
| `function.memory` | `'512 MB'` | 128 MB–10240 MB |
| `function.timeout` | `'90 seconds'` | up to 15 minutes |
| `function.architecture` | `'arm64'` | |
| `function.concurrency.reserved` / `.provisioned` | unset | `reserved` must be ≥ `queue.maxConcurrency` |
| `queue.batchSize` | `10` | above 10 needs `batchWindow` ≥ 1 second |
| `queue.batchWindow` | unset | up to 5 minutes |
| `queue.maxReceive` | `3` | deliveries before the DLQ |
| `queue.maxConcurrency` | unset | 2–1000, caps the SQS → lambda fan-out |
| `queue.visibilityTimeout` | 6× timeout (on the local emulator: timeout + 10 s) | never below the function timeout; a declared value is kept on the emulator too |
| `trigger.sources` | unset | `eventbridge*` only — filters on the event `Source` |
| `trigger.path` / `.suffix` / `.events` | — | `s3` only — see above |
| `trigger.schedule` / `.timezone` / `.payload` | — | `schedule` only |
| `changes` | all three | `dynamodb-stream` only — `'created'`, `'updated'`, `'deleted'` |
| `batchSize` | `100` | `dynamodb-stream` only — 1–10000. With `function` (and `changes`), the only stream settings you can set |

`queue` applies to `eventbridge-sqs` and `s3`. Two concurrency knobs, two meanings: `function.concurrency.reserved` caps the lambda for every trigger; `queue.maxConcurrency` caps only how many invocations SQS starts. A `reserved` below `maxConcurrency` makes Lambda throttle and SQS bounce messages back, so the generator rejects it.

### Naming — stage first, the type last

Every name is `<stage>-<project>-<name>-<type>`. With `project: 'acme'`, `infra: { bucket: 'files' }`, `turystack.domainCodes: { billing: 'bil' }` in the root `package.json` and `--stage dev`:

| Resource | Name |
|---|---|
| Bus | `dev-acme-bus` |
| The one role (when the stack creates it) | `dev-acme-workers-role` — one for the whole app, never one per domain |
| Bucket | `dev-acme-files-<hash6>-bucket` — a short stable hash of account + project, since bucket names are global |
| Function | `dev-acme-<dom>-<handler>-fn` — `dev-acme-bil-expire-checkout-sessions-fn` |
| Handler queue / DLQ (or stream on-failure queue) | `dev-acme-<dom>-<handler>-q` / `-dlq` |
| Function and rule of an `eventbridge` handler | `dev-acme-<dom>-<handler>-direct-fn` / `-direct-rule` — a handler that gains or loses its queue is created beside the running one, never over it |
| Bus rule | `dev-acme-<dom>-<handler>-rule` |
| Schedule | `dev-acme-<dom>-<handler>-sch` |
| Role inline policy | `dev-acme-workers-policy` |
| SSM values | `/dev/acme/<KEY>` |
| SST app | `acme-workers` |

- `<dom>` is the 3-letter code of the handler's domain, read from where its entry sits: `src/domains/<domain>/` takes the code the root `package.json` declares for `<domain>` (`turystack.domainCodes` — one per package of `domains/`, the domain's business-rule id prefix lowercased: `BIL-14` → `bil`); a library's consumer takes its fixed one — `src/notifications/` → `ntf` (the `NotificationHandler` of `@turystack/nestjs-notifications`), `src/database-translation/` → `trl`. A project domain declaring one of these codes fails `readDomainCodes`. A handler in no domain folder, or in a domain without a code, fails `generate`; so does a code of anything but three lowercase letters, or one given to two domains (`readDomainCodes`).
- `<handler>` is the `@Handler` class name in kebab-case without `Handler`: `ExpireCheckoutSessionsHandler` → `expire-checkout-sessions`. It is the handler's intent, at most 25 characters (`gate:handler-name-length` of `@turystack/proof-mode-gates`): with the longest stage (12) and project (16) every 64-character name then fits whole. Two classes of one domain with the same `<handler>` fail `generate`.
- `workersBundleName(dom, handler)` is the one spelling of `<dom>-<handler>`: the middle of every name above, and the name of the handler's bundle — `<dom>-<handler>.mjs`, Lambda handler `<dom>-<handler>.handler`. No dot inside it: the Lambda runtime cuts the module name at the first dot.
- **Abbreviated past AWS's limit** (function, role, rule, schedule 64; queue and DLQ 80; bucket 63): `<stage>-<project>-` and the `-<type>` are kept, the middle is cut and 4 hex characters of the sha256 of the full name go before the type — `mariaeduarda-acme-marketplace-ntf-notify-organization-me-6388-fn` (64, a handler over 25 characters). Deterministic, and two names that differ only past the cut still differ. A safety net: a handler within 25 characters never reaches it.
- **Migrating a deployed stack.** A stage deployed under the previous names (`<stage>-<project>-workers-<handler>-fn`, `-queue`, `-schedule`) gets its functions, queues, rules and schedules recreated under the new ones on the next deploy. The old functions, rules and schedules are removed; the old queues and DLQs leave the stack but stay in AWS (they are retained), and nothing reads them any more. Drain every queue and DLQ of the stage before that deploy, then delete the old ones.
- **The stage** is free: `dev`, `stg`, `prd`, one the project names (`qa`), or a developer's own (`joao`) — at most 12 lowercase letters and digits, starting with a letter. No `-`: it separates the stage from the project, so `joao-x` + `acme` and `joao` + `x-acme` would name the same resources. `prod`, `production`, `staging` and `development` are refused — they read as a deploy stage.
- The stack computes the names when SST knows the stage, with `awsResourceName` of `@turystack/nestjs-events/names` — the same function the CLI and the invoker use, a copy of `@turystack/infra`'s, held identical by a parity test.
- The SST app name is the stack's identity: `generate` fails when `sst.config.ts` does not name the app `<project>-workers`.

### What the stack holds

- **One bus per stage** (`<stage>-<project>-bus`), created by the stack — never the AWS `default` bus, which every stage of the account shares. Its name reaches each function as `EVENT_BUS_NAME` (with `events:PutEvents` permission) and is read by the API from SSM at `/<stage>/<project>/EVENT_BUS_NAME`, which `turystack-infra up` writes (the stack does not).
- **The idempotency table** (`<stage>-<project>-idempotency-table`): on demand, partition key `pk`, TTL on `expires_at`, retained on removal. Its name reaches each function as `IDEMPOTENCY_TABLE_NAME`; the role may `dynamodb:GetItem`, `PutItem` and `DeleteItem` on it alone. Retained with a fixed name: a stage removed and deployed again finds it in place and has to import it into the stack.
- **The outbox relay**, when the workers app resolves `@turystack/nestjs-database` and `pg` (a PostgreSQL project; the relay reads `DATABASE_URL` like every function): this package's own entry (`node_modules/@turystack/nestjs-events/dist/event-outbox/relay-event-outbox.handler.js`, domain code `obx`) as a `schedule` handler, every minute, 1-minute timeout.
- **The project bucket**, when `infra.bucket` is set: EventBridge notifications on, retained on removal. Every function may read and write it (`s3:GetObject`, `PutObject`, `DeleteObject`, `ListBucket`); its name reaches each function as `BUCKET_NAME` and is written to SSM at `/<stage>/<project>/BUCKET_NAME` for the API.
- **The environment**: the names the workers' config schema declares (`defineConfigSchema` of `@turystack/nestjs-config`), plus `DATABASE_URL` when the stack deploys the outbox relay — never a `.env`, which a pipeline's checkout does not have. Every function receives all of them, valued in SSM at `/<stage>/<project>/<KEY>`: what is not a secret goes in the function's environment at deploy, a secret is read by the function itself (next item) — except in `sst dev`, where the functions run on the machine and read the root `.env` (see *Developing with `sst dev`*). A name the schema accepts unset (`.optional()`, a default) may be absent from SSM: the deploy lists it and the stack leaves it out (`NESTJS_EVENTS_UNSET_KEYS`, which only the CLI sets). `EVENT_BUS_NAME` and `BUCKET_NAME` come from the stack itself, never from SSM. Keys Lambda reserves and every other `AWS_*` key (`AWS_PROFILE`, `AWS_ENDPOINT_URL`, ...) are skipped — in a function they would override the execution role.
- **The secrets** of these functions never go in the environment (the realtime authorizer, which `turystack-infra` creates, still reads its own there), which Lambda caps at 4 KB and shows to anyone with `lambda:GetFunctionConfiguration`. The function gets `SECRETS_PREFIX`, `SECRETS_NAMES` and `SECRETS_REVISION` (the parameters' versions), and `Serverless.create` reads the values from SSM on the cold start, before the Nest module, into `process.env`: `GetParameters`, ten names per call, once per process. One that does not exist fails the boot with its name.
  - *Which keys*: the catalogue of `@turystack/nestjs-config` decides. A key outside it is a secret; so is every key of an app without the catalogue. `generate` lists them.
  - *Permission*: `ssm:GetParameters` on `/<stage>/<project>/*`, and `kms:Decrypt` with the account's default SSM key, through SSM, for those parameters only.
  - *Rotation*: a new value reaches new cold starts at once, and every function on the next deploy, whose `SECRETS_REVISION` changed.
  - *Order*: read a secret in a provider or a factory, never while a module is imported — imports run before the read.
  - *Network*: a function in the VPC reaches SSM the way it reaches EventBridge.
- **The bundle's externals**: Nest's optional packages, plus every optional peer (`peerDependenciesMeta.<name>.optional`) of the app's runtime dependencies that nothing installed and a handler's bundle imports — `nodemailer` beside an SES-only `@turystack/nestjs-notifications`, `pg-native` beside `pg`. esbuild fails a bundle on an import it cannot resolve, even one reached only when the feature is configured; left external, the library that imports it reports it missing if it is ever used. `generate` finds them by bundling the entries with esbuild from the app, a batch of them per call so that they share one reading of the dependencies (without esbuild in the app it keeps every missing optional peer external, which changes no bundle), lists each with the package that declares it and the entries that import it, and writes them into every function's `nodejs.esbuild.external`. An optional peer that is installed (the AI SDKs of `@turystack/nestjs-database/translation`) is bundled.
- **Stream ARNs come from SSM** until the stack creates tables: `/<stage>/<project>/STREAM_<TABLE>` (`String`), the name from `streamEnvName(table)` of `@turystack/nestjs-config/env` (`order_item` → `STREAM_ORDER_ITEM`). Each stream function may `dynamodb:DescribeStream`, `GetRecords` and `GetShardIterator` on its own stream, `ListStreams` on `*` (IAM cannot scope it), and `sqs:SendMessage` to its on-failure queue. One policy on the one role serves every function, so each stream function may read every declared stream and send to every DLQ.
- **Same config for every stage.** The stage is only `--stage`; `removal: 'retain'` everywhere, plus the queue retention above.

### The one role, and the Postgres VPC

**Every function runs as one role, and Scheduler invokes the scheduled ones with it — never a role per function or per schedule.** Which role:

- With `infra.role` in `WorkersModule.register`, `@turystack/infra`'s `<stage>-<project>-workers-role` (trusting `lambda.amazonaws.com` and `scheduler.amazonaws.com`, under the stage's permissions boundary), read from SSM — on every deployed stage.
- Without it, or in `sst dev` (a developer's stage, which nothing provisions), the stack creates `<stage>-<project>-workers-role` itself, trusting the same two services.

`infra.role` and `infra.vpc` switch these on: set both when `infra/infra.ts` declares `workers()`. The three values configure the stack and never reach the functions; `turystack-infra up` writes them per stage. A stage that holds a role or a network the module does not use refuses `diff` and `deploy`.

| Option | SSM value (`/<stage>/<project>/<KEY>`) | Effect |
|---|---|---|
| `infra.role` | `WORKERS_ROLE_ARN`, `String`: `arn:aws:iam::<account>:role/<name>` (no path) | every function and schedule runs as this role (outside `sst dev`) |
| `infra.vpc` | `WORKERS_VPC_SUBNETS`, `StringList`: `subnet-a,subnet-b` | every function joins these private subnets (outside `sst dev`) |
| `infra.vpc` | `WORKERS_VPC_SECURITY_GROUPS`, `StringList`: `sg-1` | …with these security groups |

- **The role is completed by the stack.** SST uses a given role as-is, without the permissions it would otherwise grant. So the stack adds one inline policy to it, named `<stage>-<project>-workers-policy`, with what that stage's functions need: logs, `events:PutEvents` on the bus, the project bucket, consuming its queues, sending to the async DLQs and stream on-failure queues, `lambda:InvokeFunction` on the scheduled functions (Scheduler invokes them as the role), reading the declared streams, with a VPC the network-interface actions and, in `sst dev`, the Live connection (`appsync:EventConnect`, `EventPublish`, `EventSubscribe`). Each stage owns its own policy on a shared role; removing a stage removes only that one. Everything else the handlers touch (DynamoDB, secrets…) is granted on the role itself.
- Every function, failure destination and queue subscription waits for that policy — AWS checks the role when it creates them. A freshly created IAM policy can still take seconds to apply, so a first deploy may need a retry.
- **Inside the VPC there is no internet** unless the subnets route through a NAT gateway. Publishing to the bus from a handler needs a NAT or an `events` VPC endpoint; reaching the bucket needs a NAT or an `s3` gateway endpoint; reaching Postgres needs the security group allowed on its port.
- `deploy` checks the three values exist and are well-formed before SST runs.

### Commands

Run inside `apps/workers` (needs `sst`, `@aws-sdk/client-ssm` and `@aws-sdk/client-sts` as dev dependencies there; add `.sst` to `.gitignore`).

```bash
nestjs-events generate            # clean build → discover → write sst.generated.ts (+ sst.config.ts once)
nestjs-events generate --check    # CI gate: fail when sst.generated.ts is stale (a handler or the config schema changed)
nestjs-events size [--max-mb 8] [--allow-rendering rep-monthly-report]
                                  # weigh every function's bundle, CI gate
nestjs-events diff   --stage dev
nestjs-events deploy --stage dev [--profile acme-dev] [--region us-east-1]
nestjs-events remove --stage dev --yes
nestjs-events dev    --stage joao      # sst dev (Live) on your own stage
nestjs-events local  --stage local [--env-file ../../.env --env-file docker.env] [--watch]
                                       # the stack on a local AWS emulator, never AWS
```

`size` bundles every entry minified, as the deploy does, and lists them the heaviest first with the packages that weigh the most. It fails over `--max-mb` (default 8), and when a function outside `src/notifications/` bundles `react-dom`, `tailwindcss` or `prettier`: one that only sends notifications imports `NotificationsSenderModule` of `@turystack/nestjs-notifications`, and one that does render names itself in `--allow-rendering`.

`deploy` never logs in. It expects credentials in the environment (`AWS_PROFILE`, SSO cache, CI role), then checks before SST runs:

1. who the credentials are — account, region and ARN are printed;
2. the stage is a stage name, and the bucket does not start with a prefix S3 reserves (names past AWS's caps are abbreviated, never refused);
3. every key the config schema requires and every `STREAM_<TABLE>` exists in SSM for the stage, and the role/VPC values and stream ARNs are well-formed — missing ones are listed with the `put-parameter` command, and an optional key that is absent is named, without stopping;
4. every value fits a standard SSM parameter, 4096 bytes — the advanced tier is paid and never used;
5. the environment, which holds no secret, fits Lambda's 4 KB (256 bytes kept for SST's own keys).

### Developing with `sst dev` (Live)

```bash
nestjs-events dev --stage joao [--profile acme-sandbox] [--region us-east-1]
```

- Each developer has a stage of their own (`joao`); `dev` refuses `dev`, `stg`, `prd` and any other stage the project deploys (the one whose `WORKERS_ROLE_ARN` `@turystack/infra` wrote in SSM) — SST deploys a stub of every function, and a deployed stage would have its functions replaced by stubs pointing at one machine.
- It generates the stack (building once unless `--no-build`), checks the credentials and the stream ARNs (the one value a developer's stack reads from SSM), then runs the app's `build:watch` script — or `pnpm exec tsc --watch -p tsconfig.build.json` — beside `sst dev --stage <yours> --mode=mono` (one output stream, shared with the watcher). The watcher stops when `sst dev` exits.
- SST deploys the stage — bus, queues, rules, schedules, the stack's own role — with each function as a stub that forwards its invocations to the machine, where the handler runs from `dist` (which `tsc --watch` keeps current).
- A Live function has `SST_DEV` set (SST's *Live* page). The stack gives it nothing from SSM, and `Serverless.create` reads the monorepo's root `.env` into it: `DATABASE_URL` on `localhost`, the local Redis. Keys already set win — `EVENT_BUS_NAME` and `BUCKET_NAME` are the stage's. `AWS_*` keys are never read, as the stack never hands them to a function: a `.env` `AWS_ENDPOINT_URL` (the API's local emulator) would send the Live function's SDK calls there instead of the stage.
- `isLiveEnvironment()` (`@turystack/nestjs-events/workers`) is `true` in a Live function only — never in a deployed one. Gate developer-only output on it, such as the message block `printInMemoryMessages` (`@turystack/nestjs-notifications`) prints.
- The API and the workers are separate processes; e-mail sent by a worker lands in the test inbox's folder store.

### On a local AWS emulator — `local`

```bash
AWS_ENDPOINT_URL=http://127.0.0.1:4566 AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test \
  nestjs-events local --stage local --env-file ../../.env --env-file docker.env [--watch]
```

The stack `deploy` creates, created instead on a local emulator (Floci, LocalStack) — so the async path runs on one machine: the API publishes, the bus routes, the queue delivers, the function runs.

- **Never AWS.** Before anything runs it refuses unless `AWS_ENDPOINT_URL` is `http(s)` on `127.0.0.1`, `localhost`, `::1` or a docker service name (one label, no dot, resolving only to loopback or a private network — a search domain can complete a bare name into a public host), the keys are the emulator's `test` / `test`, and no `AWS_PROFILE`, `AWS_DEFAULT_PROFILE` or `AWS_SESSION_TOKEN` is set. Every SDK client is then built with that endpoint and those keys, never the default credential chain. It also refuses `dev`, `stg` and `prd` as the stage.
- **The deployed shape.** It builds, discovers and plans like `generate` (writing no file), and names every resource with the deploy's own functions: `<stage>-<project>-bus`, `<stage>-<project>-workers-role`, and per handler its DLQ, queue (visibility, redrive after `maxReceive`), `/aws/lambda/<fn>` log group, function (memory, timeout, architecture, `nodejs24.x`), rule (the plan's pattern) and event source mapping (batch, window, `maxConcurrency`, partial batch responses) — or, for an `eventbridge` handler, the rule straight to the function with the async DLQ, and for a `schedule`, the Scheduler schedule with the envelope the AWS adapter reads. `s3` and `dynamodb-stream` handlers are listed as not provisioned: no project bucket or table stream on the emulator.
- **The deployed bundle.** Each handler is bundled as SST does (esbuild, ESM for Node 24, SST's banner, Nest's optional packages and the optional peers nothing installed left out) into `<dom>-<handler>.mjs`, run as `<dom>-<handler>.handler`. The module name has no dot: Lambda's Node.js runtime cuts it at the first one, so `send-email.handler.mjs` with handler `…send-email.handler.handler` would load `send-email` and fail. (SST's own build writes `bundle.mjs` with handler `bundle.handler`, so the deploy never had the problem.) The entries are bundled once, eight per esbuild call: they share one reading of the dependencies, and the same call says which optional peers each one imports.
- **The environment** comes from the env files (`--env-file`, repeatable, a later file wins; default the root `.env`), filtered as the deploy filters it — only the keys the config schema declares, the others listed; no `AWS_*`, Lambda-reserved or role/VPC key — plus `EVENT_BUS_NAME` and `IDEMPOTENCY_TABLE_NAME`, the stack's. Secrets are written to the emulator's SSM (`SecureString`, `/<stage>/<project>/<KEY>`) and read by the function on its cold start, as on a stage; one with no value stays in the environment, empty. A secret no file names any more stays in the emulator. Each key of the environment is listed with its value masked (`•••• set`, or `(empty)` — a handler that requires it refuses at boot), never the value nor its length; keys of the schema no file gives a value are named. A declared key of the root `.env` reaches every function as on a stage — the AI provider's keys reach the translator this way, so `docker.env` overrides only what differs on the emulator. A value over 4096 bytes, or an environment over Lambda's 4 KB, is refused, as on a stage.
- **Idempotent.** Each resource is created when missing, brought to the plan when it differs (a function's code by `CodeSha256`) and left alone otherwise. What the emulator holds under `<stage>-<project>-` that the plan no longer has — a renamed or removed handler's — is pruned: rules, functions with their mappings and schedules removed, queues, DLQs and log groups kept and listed as `orphan`. Nothing outside the prefix is touched. Rules are read from the project's bus only; every other kind shares the emulator's namespace, so a name is the project's only when the segment after the prefix is one of its domain codes (or the legacy `workers`) — `local-shop-` is also the start of a project `shop-pro`'s names, which are listed as `orphan` (another project's) and never removed. Schedules are read from the `default` group, where they are created.
- **The idempotency table** is created on demand with its TTL, tagged `turystack:local=<stage>-<project>`, and never pruned (it holds data); a table under the name with another key or another project's tag is refused, untouched.
- It ends with a table — type, name, what this run did (`created`, `updated`, `unchanged`, `removed`, `orphan`), detail.
- `--watch` rebuilds on a change under `src/` (`pnpm run build`) and updates the code of the functions whose bundle changed. A new or removed handler needs a new run.
- The workers app installs what it runs (devDependencies): `esbuild` and `@aws-sdk/client-dynamodb`, `-eventbridge`, `-iam`, `-lambda`, `-cloudwatch-logs`, `-scheduler`, `-sqs`, `-ssm`, `-sts`. A missing one is named with the `pnpm add -D` that adds it.

The handlers point at the `tsc` output (`dist/**/*.handler.js`), never the TypeScript source: SST bundles with esbuild, which does not emit `emitDecoratorMetadata`, and Nest's constructor injection needs it. Name lambda entries `*.handler.ts`.

## API

| Export | From | Description |
|---|---|---|
| `defineEvent` / `EventContract` / `EventPayload<E>` | `@turystack/nestjs-events` | The event contract and its payload type |
| `PublisherModule.register(options)` / `registerAsync` | `/publisher` | Global publisher for the API — always a bus: the emulator's locally, AWS's on a stage |
| `PublisherTestingModule.register({ project })` | `/testing` | The publisher of a test: records, delivers in-process, never a bus |
| `PublisherService` | `/publisher`, `/workers` | `publish(event, data)`, `flush()` and `track(work)` |
| `WorkersModule.register(options)` | `/workers` | Event parsing plus the publisher; `project` and `infra` name the stack |
| `@Handler(source, options, infra)` | `/workers` | Registers the handler class (applies `@Injectable`). `options`: `{ event }`, `{ events }` or `{ allEvents: true }` for `eventbridge*`, `{ table }` for `dynamodb-stream`, `{ schema? }` otherwise. `infra` is required for `s3` and `schedule` |
| `ReceivedEvent<E>` | `/workers` | What a `{ events }` handler receives: `{ name, data }` per event, `data` parsed by its schema |
| `EventEnvelope` | `/workers` | The second argument of `execute`: `{ actor?, correlation_id?, published_at? }` |
| `DeliveredEvent` | `/workers` | What an `{ allEvents: true }` handler receives: `{ name, data, correlation_id?, actor?, published_at?, actor_rejected? }` |
| `Serverless.create(module)` | `/workers` | Returns the lambda function; boots the context once on first invoke |
| `isLiveEnvironment(environment?)` | `/workers` | `true` only in a handler `sst dev` runs on the developer's machine (`SST_DEV`) |
| `S3Object` | `/workers` | What an `s3` handler receives: `{ bucket, key, size, eTag }` |
| `TableChange<T>` / `TableChangeOf<Table>` | `/workers` | What a `dynamodb-stream` handler receives |
| `HandlerInfra<Source>` | `/workers` | Type of the third `@Handler` argument |
| `ServerlessAdapter` / `SERVERLESS_ADAPTER` | `/workers` | Parsing contract + DI token |
| `PublisherAdapter` / `PUBLISHER_ADAPTER` | `/publisher` | Transport contract + DI token |
| `runCli`, `planInfra`, `renderGenerated` | `/infra` | The CLI and its programmatic API |
| `awsResourceName`, `workersResourceName`, `workersRoleName`, `busName`, `handlerSlug` | `/names` | Every resource name — what the generated stack imports |
| `publishedEvents(app)` | `/testing` | Reads what `PublisherTestingModule` recorded: `all`, `names`, `of`, `count`, `clear` |
| `MemoryPublisherAdapter` | `/testing` | The recording transport behind `PublisherTestingModule` |
| `createHandlerInvoker(options)` | `/testing` | `invoke(id, { payload?, scope? })` — one handler, its real event, locally or on a stage (never `prd`) |
| `ProductionInvocationRefusal` | `/testing` | What `invoke` throws on `prd`, before anything is sent |

## Testing — invoke a handler

An E2E suite proves a handler by invoking it, never by publishing on the bus: only that handler runs, and the answer says whether it failed.

```ts
const handlers = createHandlerInvoker({
  handlers: {
    'order.reserve-stock': { domain: 'ord', event: 'order.created', handler: 'ReserveStockHandler', source: 'eventbridge-sqs' },
    'user.send-birthday': { domain: 'usr', handler: 'SendBirthdayHandler', source: 'schedule' },
  },
  project: 'acme', stage: 'stg', target: 'stage',
})
await handlers.invoke('order.reserve-stock', { payload: { order_id } })
await handlers.invoke('user.send-birthday', { scope: { user_ids: [user.id] } })
```

| Target | Calls | With |
|---|---|---|
| `local` | `functions[<Handler>](event, context)` in process — the entry's `Serverless.create(Module)` | a Lambda-shaped context |
| `stage` | `lambda:Invoke` (`RequestResponse`) of `<stage>-<project>-<domain>-<handler>-fn` — `domain` is the declaration's 3-letter code (`'eml'`, the domain's from `turystack.domainCodes`), abbreviated as the stack names it | `client`, or a `LambdaClient` of `@aws-sdk/client-lambda` |

On `prd` every invocation throws `ProductionInvocationRefusal` before anything leaves: the invoker hands a handler an event no real source sent, so it is proved on `stg`, never in front of real customers.

| Source | Event sent |
|---|---|
| `eventbridge` | the bus event, `detail` the publisher's envelope of `payload` |
| `eventbridge-sqs` | an SQS batch of one record holding that bus event |
| `s3` | an SQS batch of one record holding the `aws.s3` event of `payload` (an `S3Object`) |
| `schedule` | Scheduler's input: `payload` plus `scope`, plain JSON |

- The events come from `workers/aws/aws.envelope.ts`, which the adapter and the generated schedule use too.
- `schedule` requires `scope` with at least one id; other sources refuse it. Its schema declares `scope` optional, or zod strips it. Refusals, an unknown id and a stage or project that is no name throw before anything is invoked.
- The answer: `{ status, result?, error?, batch_item_failures, duration_milliseconds, function_name }`. A failed `lambda:Invoke` (access, missing function) throws.
- `dynamodb-stream` handlers are not invokable yet.

## Adapters

| Adapter | Publisher | Workers |
|---|---|---|
| `'aws'` | EventBridge `PutEvents` on the project bus | EventBridge events, directly or through SQS; S3 object events via EventBridge; Scheduler; DynamoDB streams; SQS and stream partial batch failures |

The publisher's transport sits behind `PublisherAdapter` (`publish(input: OutgoingPublish)`, where `OutgoingPublish` is `{ name, data, correlationId?, actor?, publishedAt?, detail?, source? }` — `actor` and `publishedAt` read by the service, `detail` and `source` the outbox's stored row). Parsing sits behind `ServerlessAdapter` (`parseEvent` → records + source, `formatResponse` → runtime response).

## Peer dependencies

| Package | When needed |
|---|---|
| `@aws-sdk/client-eventbridge` | Always — the publisher's transport |
| `@nestjs/common`, `@nestjs/core`, `reflect-metadata`, `rxjs` | Always |
| `@turystack/nestjs-logger` | Always |
| `zod` | Always — event schemas |
| `@turystack/nestjs-context` | Optional — correlation id across publish and handle |
| `@aws-sdk/client-ssm` | Optional — the infra CLI and the secrets of the functions, bundled into each; in `apps/workers` |
| `@aws-sdk/client-sts`, `sst` | Optional — the infra CLI, in `apps/workers` |
| `esbuild`, `@aws-sdk/client-eventbridge`, `-iam`, `-lambda`, `-cloudwatch-logs`, `-scheduler`, `-sqs`, `-sts` | Optional — `nestjs-events local`, devDependencies of `apps/workers` (loaded from there) |
| `@aws-sdk/client-lambda` | Optional — `/testing` on a stage without a given `client` |
| `@turystack/nestjs-idempotency`, `@aws-sdk/client-dynamodb` | The workers — every consumer deduplicates through them |
| `@turystack/nestjs-database`, `drizzle-orm` | Optional — the outbox (a PostgreSQL app) and its relay |
