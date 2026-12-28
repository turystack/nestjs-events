import type { TableChangeType } from '@/workers/stream/stream.types.js'
import type { EventSource } from '@/workers/workers.types.js'

/** Duration up to minutes, in the SST spelling (`'30 seconds'`, `'5 minutes'`). */
export type InfraDuration =
	`${number} ${'second' | 'seconds' | 'minute' | 'minutes'}`

/** Duration up to hours, in the SST spelling (`'2 minutes'`, `'1 hour'`). */
export type InfraLongDuration = InfraDuration | `${number} ${'hour' | 'hours'}`

/** Memory size in the SST spelling (`'512 MB'`, `'1 GB'`). */
export type InfraSize = `${number} ${'MB' | 'GB'}`

/** Lambda settings shared by every infra-backed source. */
export type FunctionInfra = {
	/** Defaults to `'arm64'`. */
	architecture?: 'arm64' | 'x86_64'
	/**
	 * Lambda concurrency. `reserved` caps the function for every trigger —
	 * keep it at or above `queue.maxConcurrency`, or SQS gets throttled and
	 * messages bounce back to the queue.
	 */
	concurrency?: {
		provisioned?: number
		reserved?: number
	}
	/** Defaults to `'512 MB'`. */
	memory?: InfraSize
	/** Defaults to `'90 seconds'`. Lambda caps it at 15 minutes. */
	timeout?: InfraDuration
}

/**
 * Extra rule filter for bus handlers. The event itself comes from the
 * `{ event }` option — its `name` is the rule's `DetailType`.
 */
export type EventBridgeTrigger = {
	/** Only events whose `Source` is one of these — the publisher's `eventBridge.source`. */
	sources?: [
		string,
		...string[],
	]
}

/** The handler's own queue between the bus and the function. */
export type QueueInfra = {
	/** Records per invocation, 1–10000. Defaults to `10`. */
	batchSize?: number
	/** How long to gather a batch, up to 5 minutes. Defaults to `'0 seconds'`. */
	batchWindow?: InfraDuration
	/** Concurrent invocations SQS may fan out to, 2–1000. Unset means no cap. */
	maxConcurrency?: number
	/** Deliveries before a record moves to the dead-letter queue. Defaults to `3`. */
	maxReceive?: number
	/** Defaults to 6× the function timeout, as AWS recommends. */
	visibilityTimeout?: InfraLongDuration
}

/** Which files of the project bucket invoke an `s3` handler. */
export type S3Trigger = {
	/** S3 events to react to. Defaults to `['Object Created']`. */
	events?: [
		S3EventName,
		...S3EventName[],
	]
	/** Key prefix inside the project bucket, e.g. `'avatars/'`. */
	path: string
	/** Optional key suffix, e.g. `'.png'`. */
	suffix?: string
}

/** S3 object events EventBridge delivers (`detail-type`). */
export type S3EventName = 'Object Created' | 'Object Deleted'

/** A recurring EventBridge Scheduler trigger. */
export type ScheduleTrigger = {
	/** Delivered as the handler's record body. Defaults to `{}`. */
	payload?: unknown
	/** `rate(5 minutes)` or `cron(0 3 * * ? *)`. */
	schedule: `rate(${string})` | `cron(${string})`
	/** IANA timezone the cron expression runs in. Defaults to UTC. */
	timezone?: string
}

/**
 * Deploy-only settings per source — the third `@Handler` argument. A custom
 * adapter's source missing from this map gets `never`. The uppercase keys are
 * the deprecated spellings of the lowercase ones, with the same settings.
 */
export interface InfraSourceMap {
	'dynamodb-stream': {
		/** Records per invocation, 1–10000. Defaults to `100`. */
		batchSize?: number
		/**
		 * Writes that invoke the handler — the event source mapping's filter,
		 * so the rest never invokes the function. Defaults to all three.
		 */
		changes?: [
			TableChangeType,
			...TableChangeType[],
		]
		function?: FunctionInfra
	}
	eventbridge: {
		function?: FunctionInfra
		trigger?: EventBridgeTrigger
	}
	'eventbridge-sqs': {
		function?: FunctionInfra
		queue?: QueueInfra
		trigger?: EventBridgeTrigger
	}
	s3: {
		function?: FunctionInfra
		queue?: QueueInfra
		trigger: S3Trigger
	}
	schedule: {
		function?: FunctionInfra
		trigger: ScheduleTrigger
	}
	/** @deprecated Write `'dynamodb-stream'`. */
	'DYNAMODB-STREAM': InfraSourceMap['dynamodb-stream']
	/** @deprecated Write `'eventbridge'`. */
	EVENTBRIDGE: InfraSourceMap['eventbridge']
	/** @deprecated Write `'eventbridge-sqs'`. */
	'EVENTBRIDGE-SQS': InfraSourceMap['eventbridge-sqs']
	/** @deprecated Write `'s3'`. */
	S3: InfraSourceMap['s3']
	/** @deprecated Write `'schedule'`. */
	SCHEDULE: InfraSourceMap['schedule']
}

/** Sources the infra generator provisions. */
export type InfraSource = keyof InfraSourceMap

/** Third `@Handler` argument for `source`; `never` when the source has no infra. */
export type HandlerInfra<S extends EventSource> = S extends InfraSource
	? InfraSourceMap[S]
	: never
