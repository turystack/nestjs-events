import type {
	AwsEventSource,
	LegacyAwsEventSource,
} from '@/workers/aws/aws.types.js'

/**
 * Each deprecated uppercase trigger name and the lowercase one it stands for.
 * Only the built-in AWS names: a custom adapter's source is its own spelling.
 */
const LEGACY_SOURCES: Readonly<Record<LegacyAwsEventSource, AwsEventSource>> = {
	'DYNAMODB-STREAM': 'dynamodb-stream',
	EVENTBRIDGE: 'eventbridge',
	'EVENTBRIDGE-SQS': 'eventbridge-sqs',
	S3: 's3',
	SCHEDULE: 'schedule',
}

/** The lowercase name a source is read as: a legacy uppercase one lowercased, any other unchanged. */
export type CanonicalSource<S extends string> = S extends LegacyAwsEventSource
	? Lowercase<S>
	: S

/**
 * The name a trigger is read as everywhere past `@Handler`: the deprecated
 * uppercase spellings (`'EVENTBRIDGE-SQS'`) become their lowercase twin
 * (`'eventbridge-sqs'`), so the metadata, the infra plan and the generated
 * stack are the same whichever spelling the handler used. Anything else —
 * the lowercase names, a custom adapter's source — is returned as is.
 */
export function canonicalSource<S extends string>(
	source: S,
): CanonicalSource<S> {
	const lowercase = Object.hasOwn(LEGACY_SOURCES, source)
		? LEGACY_SOURCES[source as LegacyAwsEventSource]
		: source
	return lowercase as CanonicalSource<S>
}
