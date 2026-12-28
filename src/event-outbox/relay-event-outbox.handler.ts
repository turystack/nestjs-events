import { RelayEventOutboxModule } from '@/outbox/outbox.handler.js'
import { Serverless } from '@/workers/workers.factory.js'

/**
 * The outbox relay's Lambda entry, deployed by the workers stack on its own
 * (`event-outbox/` → domain code `obx`). Never imported by an app.
 */
export const handler = Serverless.create(RelayEventOutboxModule)
