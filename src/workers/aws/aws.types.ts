/**
 * AWS trigger names — the source union this adapter contributes to
 * `@Handler`. Every one of them goes through EventBridge:
 *
 * - `eventbridge` — a bus rule invokes the function directly
 * - `eventbridge-sqs` — a bus rule fills the handler's queue
 * - `s3` — a file saved in the project bucket, delivered by EventBridge
 *   through the handler's queue
 * - `schedule` — EventBridge Scheduler
 *
 * And one that does not: `dynamodb-stream`, a DynamoDB table's stream read by
 * a Lambda event source mapping.
 */
export type AwsEventSource =
	| 'dynamodb-stream'
	| 'eventbridge'
	| 'eventbridge-sqs'
	| 's3'
	| 'schedule'

/**
 * The uppercase spellings of {@link AwsEventSource} (`'EVENTBRIDGE-SQS'`, …),
 * still accepted by `@Handler` and the testing invoker and read as their
 * lowercase twin — the same handler, the same infrastructure.
 *
 * @deprecated Write the lowercase name: `@Handler('eventbridge-sqs', …)`.
 * The uppercase ones are removed in the next major.
 */
export type LegacyAwsEventSource = Uppercase<AwsEventSource>

/** Minimal SQS event types (no dependency on @types/aws-lambda). */
export type SQSRecord = {
	/**
	 * SQS system attributes. `ApproximateReceiveCount` is how many times this
	 * message has been delivered — the only way a handler can tell a retry from
	 * a first attempt.
	 */
	attributes?: {
		ApproximateReceiveCount?: string
	}
	body: string
	eventSource: 'aws:sqs'
	messageId: string
}

export type SQSEvent = {
	Records: SQSRecord[]
}

/**
 * Minimal EventBridge event/envelope type. Appears both as the direct Lambda
 * event and inside an SQS body when the rule targets a queue.
 */
export type EventBridgeEvent = {
	'detail-type': string
	detail: unknown
	id: string
	source: string
}

/** The `detail` of an S3 event delivered by EventBridge (`source: aws.s3`). */
export type S3EventDetail = {
	bucket: {
		name: string
	}
	object: {
		etag?: string
		/** Not URL-encoded, unlike S3's own notification format. */
		key: string
		size?: number
	}
}

/** What an `s3` handler receives for each file. */
export type S3Object = {
	bucket: string
	eTag?: string
	key: string
	size?: number
}

/** SQS batch item failure response. */
export type SQSBatchResponse = {
	batchItemFailures: {
		itemIdentifier: string
	}[]
}

/**
 * A DynamoDB value on the wire. Binary arrives base64-encoded in a Lambda
 * event and in the Streams API's JSON.
 */
export type AttributeValue =
	| {
			B: string | Uint8Array
	  }
	| {
			BOOL: boolean
	  }
	| {
			BS: (string | Uint8Array)[]
	  }
	| {
			L: AttributeValue[]
	  }
	| {
			M: Record<string, AttributeValue>
	  }
	| {
			N: string
	  }
	| {
			NS: string[]
	  }
	| {
			NULL: true
	  }
	| {
			S: string
	  }
	| {
			SS: string[]
	  }

/** One record of a DynamoDB stream, as the event source mapping delivers it. */
export type DynamoDBStreamRecord = {
	dynamodb?: {
		/** Epoch seconds. */
		ApproximateCreationDateTime?: number
		Keys?: Record<string, AttributeValue>
		NewImage?: Record<string, AttributeValue>
		OldImage?: Record<string, AttributeValue>
		SequenceNumber?: string
	}
	eventName?: 'INSERT' | 'MODIFY' | 'REMOVE'
	eventSource: 'aws:dynamodb'
	/** Set on a TTL delete: `{ type: 'Service', principalId: 'dynamodb.amazonaws.com' }`. */
	userIdentity?: {
		principalId?: string
		type?: string
	}
}

export type DynamoDBStreamEvent = {
	Records: DynamoDBStreamRecord[]
}
