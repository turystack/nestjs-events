<div align="center">
  <a href="https://tury.dev"><img src="https://tury.dev/logo.svg" alt="Turystack" width="88" height="88" /></a>
  <h1>@turystack/nestjs-events</h1>
  <p>Events for NestJS on Amazon EventBridge: typed contracts, a publisher and Lambda handlers.</p>
  <p>
    <a href="https://www.npmjs.com/package/@turystack/nestjs-events"><img src="https://img.shields.io/npm/v/@turystack/nestjs-events" alt="npm version" /></a>
    <a href="https://github.com/turystack/nestjs-events/actions/workflows/typecheck.yml"><img src="https://github.com/turystack/nestjs-events/actions/workflows/typecheck.yml/badge.svg?branch=main" alt="Typecheck and Lint" /></a>
    <a href="https://github.com/turystack/nestjs-events/actions/workflows/tests.yml"><img src="https://github.com/turystack/nestjs-events/actions/workflows/tests.yml/badge.svg?branch=main" alt="Tests" /></a>
    <a href="https://github.com/turystack/nestjs-events/actions/workflows/build.yml"><img src="https://github.com/turystack/nestjs-events/actions/workflows/build.yml/badge.svg?branch=main" alt="Build" /></a>
    <a href="https://github.com/turystack/nestjs-events/actions/workflows/tests.yml"><img src="https://img.shields.io/badge/coverage-%E2%89%A585%25%20per%20file-brightgreen" alt="Coverage of at least 85% in every file" /></a>
    <a href="https://www.typescriptlang.org"><img src="https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&amp;logoColor=white" alt="TypeScript" /></a>
    <a href="https://github.com/turystack/nestjs-events/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license" /></a>
  </p>
  <p>
    <a href="https://tury.dev/libs/nestjs-events">Documentation</a> ·
    <a href="https://www.npmjs.com/package/@turystack/nestjs-events">npm</a> ·
    <a href="https://github.com/turystack/nestjs-events/issues">Issues</a>
  </p>
</div>

## What it solves

Events for NestJS on one EventBridge bus: shared event contracts, a publisher for the API, typed handlers for the workers, and the SST stack generated and deployed from them.

- **One contract, both ends:** the schema that validates a publish is the one the handler receives.
- **Handlers that declare their own infrastructure:** `@Handler` says the trigger and the queue, and the stack is generated from it.
- **Several triggers:** EventBridge, SQS, S3, schedules and DynamoDB Streams.
- **The same bus on your machine:** `nestjs-events local` provisions an emulator.

## Installation

```bash
pnpm add @turystack/nestjs-events
```

### Peer dependencies

The host application provides these:

```bash
pnpm add @aws-sdk/client-eventbridge @nestjs/common @nestjs/core @turystack/nestjs-logger reflect-metadata rxjs zod
```

Optional — install only the ones whose feature you use:

```bash
pnpm add @turystack/nestjs-context            # correlation id across publish and handle
pnpm add -D sst @aws-sdk/client-ssm @aws-sdk/client-sts  # the nestjs-events CLI, in apps/workers
pnpm add -D @aws-sdk/client-lambda           # /testing on a stage, in the e2e project
pnpm add -D esbuild @aws-sdk/client-eventbridge @aws-sdk/client-iam @aws-sdk/client-lambda \
  @aws-sdk/client-cloudwatch-logs @aws-sdk/client-scheduler @aws-sdk/client-sqs @aws-sdk/client-sts
                                              # nestjs-events local, in apps/workers
```

## Example

The API publishes a fact:

```ts
import { Injectable, Module } from '@nestjs/common'
import { defineEvent, eventIdentifierSchema } from '@turystack/nestjs-events'
import { PublisherModule, PublisherService } from '@turystack/nestjs-events/publisher'
import { z } from 'zod'

export const InvoicePaid = defineEvent(
  'billing.invoice_paid',
  z.object({ identifier: eventIdentifierSchema, invoice_id: z.string() }),
  { identifier: (fact) => [fact.invoice_id, 'paid'] },
)

@Injectable()
export class PayInvoiceUseCase {
  constructor(private readonly publisherService: PublisherService) {}

  execute(invoice_id: string): void {
    this.publisherService.publish(InvoicePaid, { invoice_id })
  }
}

@Module({
  imports: [PublisherModule.register({ project: 'acme' })],
  providers: [PayInvoiceUseCase],
})
export class AppModule {}
```

And a worker reacts to it:

```ts
import type { EventPayload } from '@turystack/nestjs-events'
import { Handler } from '@turystack/nestjs-events/workers'

@Handler('eventbridge-sqs', { event: InvoicePaid }, { queue: { maxReceive: 5 } })
export class SendReceiptHandler {
  async execute(event: EventPayload<typeof InvoicePaid>) {
    console.log(event.invoice_id)
  }
}
```

## Entry points

| Import | Role |
|---|---|
| `@turystack/nestjs-events` | `defineEvent`, `EventContract`, `EventPayload`, `PublishInput`, `encodePayload` |
| `@turystack/nestjs-events/publisher` | `PublisherModule`, `PublisherService` — the API, always on a bus (the emulator's locally, AWS's on a stage) |
| `@turystack/nestjs-events/workers` | `WorkersModule`, `@Handler` (`{ event }` or `{ events }`, optional `where`), `Serverless.create` — the workers app |
| `@turystack/nestjs-events/infra` | The `nestjs-events` CLI (`generate`, `diff`, `deploy`, `remove`, `dev`, `local`) and its programmatic API |
| `@turystack/nestjs-events/names` | `awsResourceName` and the workers' names — what the generated stack imports |
| `@turystack/nestjs-events/testing` | `PublisherTestingModule` + `publishedEvents` — the publisher of a unit test; `createHandlerInvoker` — invokes a handler from an E2E suite |

## Names

Every resource is `<stage>-<project>-…-<type>`: `dev-acme-bus`, one `dev-acme-workers-role` for the whole workers app (functions and Scheduler — one role, not one per domain), and per handler `<stage>-<project>-<dom>-<handler>-fn | -q | -dlq | -rule | -sch` — `prd-acme-ntf-send-notification-fn`, `mariaeduarda-acme-bil-expire-checkout-sessions-sch`. `<dom>` is the 3-letter code of the handler's domain: the root `package.json` declares one per package of `domains/` (`"turystack": { "domainCodes": { "billing": "bil" } }`, the domain's rule id prefix lowercased), and a library consumer has a fixed one (`notifications/` → `ntf`, `database-translation/` → `trl`). `<handler>` is the class in kebab-case, without `Handler` — its intent, at most 25 characters, so no name is ever cut. `workersBundleName(dom, handler)` (`@turystack/nestjs-events/names`) spells `<dom>-<handler>`: the middle of every name and the bundle, `<dom>-<handler>.mjs`, Lambda handler `<dom>-<handler>.handler` — no dot inside. A name over AWS's limit keeps `<stage>-<project>-` and the type, and a 4-hex hash replaces the cut middle — only a safety net. The stage is `dev`, `stg`, `prd` or a developer's own (`joao`): at most 12 lowercase letters and digits, no `-`. The project: at most 16.

A stack deployed under the previous names (`…-workers-<handler>-fn`, `-queue`, `-schedule`) gets its functions, queues, rules and schedules recreated under the new ones on its next deploy; the old queues and DLQs stay in AWS (retained), unread. Drain every queue and DLQ of the stage first, then delete the old ones.

## Trigger names

`@Handler` takes `'eventbridge'`, `'eventbridge-sqs'`, `'s3'`, `'schedule'` or `'dynamodb-stream'`. The uppercase spellings (`'EVENTBRIDGE-SQS'`, …) are **deprecated** but still accepted — read as the lowercase name, same handler, same generated infrastructure — and are removed in the next major.

## Publishing a fact

```ts
export const InvoicePaid = defineEvent('billing.invoice_paid', invoicePaidSchema, {
  identifier: (fact) => [fact.invoice_id, 'paid'],
})

this.publisherService.publish(InvoicePaid, invoice)
```

`publish` sends only the fields the schema declares, and fills the required `actor`, `occurred_at` and `identifier` the caller leaves out. The payload keeps the three. An event the bus would refuse for its size throws `EventTooLargeError` before the commit. See `src/EVENTS.md`, *`publish(event, data)`*.

## Who and when, in the handler

`execute(event, { actor, correlation_id, published_at })`: the second argument is what travelled beside the payload.

## Several events, one queue

`@Handler('eventbridge-sqs', { events: [A, B] })` is one rule listing every `detail-type`, one queue, one function. `execute` receives `{ name, data }` — `data` parsed by its event's schema, as `{ event }` hands its payload: the handler parses nothing.

## Every event, one queue

`@Handler('eventbridge-sqs', { allEvents: true })` is one rule matching the project's bus by `source` alone (the project, or `trigger.sources`), one queue, one function. `execute` receives `{ name, data, correlation_id?, actor?, published_at? }` — the payload as published and what its envelope carried — and skips what it does not know. The audit trail of `@turystack/nestjs-audit` is one.

## Filtering on content

A handler that wants only some events of a type says so with `where`, instead of an `if (…) return` in `execute`:

```ts
import type { EventPayload } from '@turystack/nestjs-events'
import { Handler } from '@turystack/nestjs-events/workers'

@Handler('eventbridge-sqs', {
  event: InvoicePaid,
  where: { intent: ['shipping_label'] },
})
class SettleEventTicketHandler {
  async execute(event: EventPayload<typeof InvoicePaid>) {
    // only ticket purchases get here
  }
}
```

- **Typed against the event.** Keys are fields of the event's payload (`z.input` of its schema — what crosses the wire); values are of the field's type, so `intent: ['refund']` on an enum without `refund` does not compile. Only scalar fields (string, number, boolean, `null`, an enum, a literal, or a list of them) are offered: a `Date`, an object or a list of objects is no leaf on the wire.
- **Only where the rule and the handler agree.** The rule sees the payload as published (`z.input`); the handler, as parsed (`z.output`). A filter is refused — by the type, and again at declaration for a caller the type did not reach — wherever the two can disagree:
  - a field with `.default()`, `.prefault()` or `.catch()`: a publisher may omit it, the rule then sees nothing and drops the event the handler would have received with the default. Make the field required in the event, or filter on another;
  - `{ exists }` on an optional field: a field set to `undefined` is published as `null` (present) and one left out is absent, while the handler reads both as `undefined`;
  - `null` in a list on an optional field, for the same reason. A required `.nullable()` field filters on `null` normally.

  A list of values and `anything-but` on an optional field are fine: absent and `undefined` match neither, as the handler would expect.
- **Operators**, the subset EventBridge supports on a bus rule ([event patterns](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern.html), [comparison operators](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-create-pattern-operators.html)):
  - a list of values — the field is any of them (`intent: ['shipping_label', 'order']`, `note: [null]`);
  - `{ 'anything-but': [...] }` — the field is present and none of them; strings only or numbers only;
  - `{ exists: true | false }` — the field is present (`null` counts) or absent; never on an optional field (above).

  Several fields are ANDed. An array field matches when any of its items does.
- **Several events.** With `{ events: [A, B] }` the one `where` applies to every event, and only a field **all** of them have compiles.
- **In the rule.** The filter goes into the bus rule under the envelope's path — `detail.json.data.<field>`, since the publisher writes superjson around the envelope — in every stack the CLI builds: `generate`/`deploy`/`dev` (SST `pattern.detail`) and `local` (the emulator's rule). EventBridge drops what does not match: it never reaches the queue, the function or the bill. The architecture document carries it on the handler's trigger (`trigger.where`).
- **Checked again on arrival.** A record that reaches the function without matching — a DLQ redrive, a direct invocation — is skipped, never handled and never failed. The check runs on the payload as the rule sees it, before the schema. It writes one `warn` line, `Record does not match the handler filter — skipped`, with a fixed field `metric: "nestjs_events.where_skipped"` (`WHERE_SKIPPED_METRIC`) beside `handler`, `event`, `record_id` and `where`.
- **Alarm on it.** The rule should already have dropped such a record, so any count is a disagreement between EventBridge and the runtime check (or a redrive replaying foreign records). On the workers' log groups, a CloudWatch Logs metric filter `{ $.metric = "nestjs_events.where_skipped" }` (value `1`) and an alarm on a sum above zero make it visible.
- **Prove the patterns on AWS at the first deploy.** The runtime's semantics were checked against the Floci emulator, not against AWS. Before relying on a filter in production, run each generated pattern (`sst.generated.ts`, or `local`'s rules) through AWS's `TestEventPattern` (`aws events test-event-pattern --event-pattern … --event …` — free, creates nothing) with a matching and a non-matching payload encoded by `encodePayload`, and the edge cases the runtime decides on its own reading: `anything-but` against `null`, against a number, against an empty list, and `exists: true` against `null`. Every one must answer as the runtime check does — the case table of `src/workers/workers.where.test.ts` (`matchesWhere`) lists the expected answers; a difference is a bug to report here, and meanwhile a reason not to use that operator.
- **Refused at declaration**: a `where` on `{ allEvents }` or a non-bus source, an empty list, a mixed `anything-but`, an unknown operator, a field with `.` or a leading `$`, a field the event's `z.object` does not declare, a field that is no scalar (a `Date`, a `bigint`, an object, `any`), and the default and optional cases above.

## Who acted — the actor block

Every publish carries, beside the correlation id, who acted: `{ actor_kind, actor_user_id, session_id, client, ip_address, user_agent }`, read off the operation's context (`@turystack/nestjs-context`), never from the caller. `actor_kind` is `user`, `operator` (a session on an `operator` audience), `provider` (a webhook that set `provider` in the context) or `system` (no person — a consumer, a job: a derived write, tied back to the person's by the correlation id). Optional and additive: the envelope stays version 2. See `src/EVENTS.md`, *The wire format*.

## CI and `sst dev`

- A running app has no in-memory transport: locally it publishes to the emulator (`local`, below), on a stage to AWS. Missing `EVENT_BUS_NAME`, or an emulator that does not answer for the bus, fails the boot with what to run (`pnpm docker:up`, `pnpm infra:local`).
- Unit tests use `PublisherTestingModule.register({ project })` of `/testing`, which records every publication and delivers none to a bus; `publishedEvents(app)` reads them (`names()`, `of(event)`, `count`, `clear`). A unit test proves the call; the emulator and a deployed stage prove the async path.
- `nestjs-events dev --stage joao` runs `tsc --watch` beside `sst dev --mode=mono` on your own stage (never `dev`, `stg`, `prd` or another the project deploys): functions are stubs in AWS and run on your machine, where `SST_DEV` makes `Serverless.create` read the root `.env` (`DATABASE_URL` on localhost). Unproven against a real AWS account so far.

## Which variables a function gets

The names come from the workers' config schema — `defineConfigSchema` of `@turystack/nestjs-config`, in the module every handler imports — and the values from SSM, `/<stage>/<project>/<NAME>`. Nothing reads a `.env` to plan a deploy, so a pipeline's checkout plans the same stack as your machine, and a name only the API or a test uses is never asked for.

- A name the schema requires and SSM does not hold stops `diff` and `deploy` before SST runs, with the `put-parameter` command for each.
- A name the schema accepts unset (`.optional()`, a default) is listed as absent and left out of the functions. Set in SSM later, it reaches them on the next deploy.
- `generate --check` fails when the schema changed and `sst.generated.ts` did not.
- With `workers()` in `infra/infra.ts`, register the role and the network it creates: `WorkersModule.register({ …, infra: { role: true, vpc: true } })`. A stage that has them in SSM refuses a deploy that does not use them.

## Secrets of the functions

A secret never travels in a function's environment, which Lambda caps at 4 KB and shows to anyone who reads its configuration. The function gets where its secrets are (`SECRETS_PREFIX`, `SECRETS_NAMES`), and `Serverless.create` reads them from SSM on the cold start, before the Nest module, into `process.env` — once per process. The catalogue of `@turystack/nestjs-config` says which key is a secret; a key outside it is one. A value over 4096 bytes, the limit of a standard SSM parameter, is refused before the deploy. See `src/EVENTS.md`, *What the stack holds*.

## A local AWS — `local`

`nestjs-events local --stage local [--env-file …] [--watch]` creates the stack `deploy` would create on a local emulator (Floci, LocalStack): bus, role, queues + DLQs, rules, schedules, functions, mappings and log groups, named by the deploy's own functions, each handler bundled as SST bundles it into `<dom>-<handler>.mjs` (no dot in the module: Lambda cuts the handler string at the first one). It refuses unless `AWS_ENDPOINT_URL` is on `127.0.0.1`, `localhost` or a docker service name and the keys are `test` / `test`, creates or updates idempotently, prunes what the plan no longer has, and prints a table of what exists. The functions get, from the env files given, the names the config schema declares — the others are listed, never given: secrets are written to the emulator's SSM and read on the cold start, as on a stage; the rest is environment. The run names the secrets and lists every environment key with its value masked (`•••• set` / `(empty)`), never the value. The API publishes there with `aws.busName` + `aws.emulator` (see `src/EVENTS.md`, *On a local AWS emulator*).

## DynamoDB Streams

`@Handler('dynamodb-stream', { table }, { changes?, batchSize? })` runs a handler on every write to a `@turystack/nestjs-database` DynamoDB table. It receives a `TableChange` — `created`, `updated` (with `changed`) or `deleted` (with `reason: 'removed' | 'expired'`) — validated by the table's declaration. The stack reads the stream ARN from SSM `/<stage>/<project>/STREAM_<TABLE>` and starts at `LATEST`. AWS recommends at most two consumers per stream, so `generate` allows two handlers per table.

## Testing handlers

`createHandlerInvoker` sends a handler the event its real source would — EventBridge, an SQS batch of one for `eventbridge-sqs` and `s3`, Scheduler's input for `schedule` — built by the same code the AWS adapter reads. One call shape, two targets:

```ts
import { createHandlerInvoker } from '@turystack/nestjs-events/testing'

const handlers = createHandlerInvoker({
  handlers: { 'user.send-birthday': { domain: 'usr', handler: 'SendBirthdayHandler', source: 'schedule' } },
  project: 'acme', stage: 'stg', target: 'stage', // lambda:Invoke of stg-acme-usr-send-birthday-fn
  // target: 'local', functions: { SendBirthdayHandler: handler } — the entry's Serverless.create
})

const invocation = await handlers.invoke('user.send-birthday', { scope: { user_ids: [user.id] } })
// { status: 'succeeded' | 'failed', result?, error?, batch_item_failures, duration_milliseconds, function_name }
```

- A `schedule` requires `scope` (`organization_ids`, `user_ids`); it reaches the handler as the payload's `scope`, so the schedule's schema declares it. Any other source refuses it.
- `failed` means the function threw (`error`) or reported its record in `batchItemFailures`.
- The call returns when the handler returns; read later effects with `eventually` of `@turystack/nestjs-testing/e2e`.
- `stage` refuses `prd`: every `invoke` throws `ProductionInvocationRefusal` before anything is sent — a synthetic event is proved on `stg`.
- `stage` needs `lambda:InvokeFunction` on the functions it invokes, named `<stage>-<project>-<dom>-<handler>-fn` (`workersResourceName`): `arn:aws:lambda:<region>:<account>:function:<stage>-<project>-<dom>-*-fn`, one per domain the suite invokes. A wider `<stage>-<project>-*-fn` also matches any other function of the project ending in `-fn`. And `@aws-sdk/client-lambda`, unless you pass `client`.
- `local` runs one handler per test file: `Serverless.create` boots exactly one `@Handler` per process.

## Architecture

`defineEvent` and `@Handler` describe themselves for the project's
architecture document (`packages/architecture`, run by `pnpm
api:generate`). Each records plain data on `globalThis`
(`Symbol.for('@turystack/nestjs-events:architecture')` for the events, the
handler registries for the handlers), and `@turystack/nestjs-events/architecture`
reads it back:

- `describeArchitecture({ appDir, root })` — the `events` section (each
  event by name, with the handlers of the process that consume it; who
  publishes it is the AsyncAPI document's) and the `handlers` section (the
  same `ArchitectureHandler` entries `workersArchitecture` reads from
  `dist/`, planned with the root's domain codes, plus the outbox relay; the
  bus, project, stages and stream tables in `meta`);
- `describeEventsArchitecture()`, `describeHandlersArchitecture(context)`,
  and `clearArchitecture()` for tests.

`@Handler` also records the file that declared the class (from the stack),
which names its domain as discovery does from `dist/`.

Only what the app imports when it boots is there: a definition no module of
the app imports is not recorded, and that is intended — the document
describes what runs, not what is lying in the repository. Names and shapes
only: never a payload, a value or an environment variable.

## Documentation

Options, API reference and examples:

**https://tury.dev/libs/nestjs-events**

## Development

```bash
pnpm install
pnpm typecheck
pnpm check
pnpm test
pnpm build
```

## License

[MIT](https://github.com/turystack/nestjs-events/blob/main/LICENSE) © Turystack
