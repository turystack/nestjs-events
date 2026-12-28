import { stripTypeScriptTypes } from 'node:module'

import * as names from '@/infra/infra.names.js'
import { NAMES_MODULE } from '@/infra/infra.render.js'

/**
 * Runs a rendered `sst.generated.ts` against fake SST and Pulumi globals and
 * records every resource it creates, with its arguments resolved: what the
 * stack would ask AWS for, read without AWS. Test-only. The fakes model the
 * calls the renderer emits, not SST — a stack that runs here is not proven
 * to deploy.
 */

/** A resolved stand-in for a Pulumi `Output`. */
class Output<T> {
	constructor(readonly value: T) {}

	apply<R>(callback: (value: T) => R): Output<R> {
		return new Output(resolve(callback(this.value)) as R)
	}
}

function resolve(value: unknown): unknown {
	if (value instanceof Output) {
		return resolve(value.value)
	}
	if (Array.isArray(value)) {
		return value.map(resolve)
	}
	if (value && typeof value === 'object' && !(value instanceof Resource)) {
		return Object.fromEntries(
			Object.entries(value).map(([key, item]) => [
				key,
				resolve(item),
			]),
		)
	}
	return value
}

/** One recorded resource. */
export type Recorded = {
	/** Arguments after the component's transforms ran, outputs resolved. */
	args: Record<string, unknown>
	/** `options.dependsOn` the transforms set, as resource ids. */
	dependsOn: string[]
	id: string
	/** `options.import` of a plain resource: the existing one it adopts. */
	import?: string
	retainOnDelete?: boolean
	type: string
}

class Resource {
	readonly arn: Output<string>
	readonly name: Output<string>

	constructor(
		readonly record: Recorded,
		physical: string,
	) {
		// a role's ARN as IAM spells it: the stack reads its name after the `/`
		this.arn = new Output(
			record.type === 'aws:iam:Role'
				? `arn:aws:iam::123456789012:role/${physical}`
				: `arn:${record.type}:${physical}`,
		)
		this.name = new Output(physical)
	}
}

/** Runs a transform `(args, options) => void`, returning what it set. */
function transformed(
	transform: unknown,
	args: Record<string, unknown> = {},
): {
	args: Record<string, unknown>
	dependsOn: string[]
	retainOnDelete?: boolean
} {
	const options: {
		dependsOn?: Resource[]
		retainOnDelete?: boolean
	} = {}
	if (typeof transform === 'function') {
		transform(args, options)
	}
	return {
		args: resolve(args) as Record<string, unknown>,
		dependsOn: (options.dependsOn ?? []).map((item) => item.record.id),
		...(options.retainOnDelete !== undefined && {
			retainOnDelete: options.retainOnDelete,
		}),
	}
}

export type StackRun = {
	/** What `workers()` returned, resolved. */
	output: unknown
	resources: Recorded[]
	/** Every resource of one type. */
	of(type: string): Recorded[]
	/** The one resource with this id. */
	byId(id: string): Recorded
}

/** Evaluates `source` (a rendered stack) for `stage`, `sst dev` or not. */
export function runStack(
	source: string,
	options: {
		dev?: boolean
		/** What the stack sees as `process.env` — empty unless given. */
		env?: Record<string, string>
		stage: string
	},
): StackRun {
	const resources: Recorded[] = []
	const add = (record: Recorded, physical: string) => {
		resources.push(record)
		return new Resource(record, physical)
	}

	const fn = (id: string, args: Record<string, unknown>) => {
		const transform = (args.transform ?? {}) as Record<string, unknown>
		const fnArgs = {
			...args,
		}
		delete fnArgs.transform
		const ran = transformed(transform.function)
		const invoke = transform.eventInvokeConfig
			? transformed(transform.eventInvokeConfig)
			: undefined
		const record: Recorded = {
			args: {
				...(resolve(fnArgs) as Record<string, unknown>),
				...(invoke && {
					eventInvokeConfig: invoke.args,
					eventInvokeDependsOn: invoke.dependsOn,
				}),
			},
			dependsOn: ran.dependsOn,
			id,
			type: 'sst:Function',
		}
		return add(record, String(record.args.name))
	}

	const subscription = (
		kind: string,
		id: string,
		target: unknown,
		args: Record<string, unknown>,
	) => {
		const transform = (args.transform ?? {}) as Record<string, unknown>
		const rule = transformed(transform.rule)
		const plain = {
			...args,
		}
		delete plain.transform
		add(
			{
				args: {
					...(resolve(plain) as Record<string, unknown>),
					name: rule.args.name,
					target:
						target instanceof Resource ? target.record.id : String(target),
				},
				dependsOn: [],
				id,
				type: kind,
			},
			String(rule.args.name),
		)
	}

	class Queue extends Resource {
		constructor(id: string, args: Record<string, unknown>) {
			const transform = (args.transform ?? {}) as Record<string, unknown>
			const ran = transformed(transform.queue)
			const plain = {
				...args,
			}
			delete plain.transform
			const record: Recorded = {
				args: {
					...(resolve(plain) as Record<string, unknown>),
					...ran.args,
				},
				dependsOn: ran.dependsOn,
				id,
				retainOnDelete: ran.retainOnDelete,
				type: 'sst:Queue',
			}
			resources.push(record)
			super(record, String(ran.args.name))
		}

		subscribe(fnArgs: Record<string, unknown>, args: Record<string, unknown>) {
			const consumer = fn(`${this.record.id}Consumer`, fnArgs)
			const transform = ((args.transform ?? {}) as Record<string, unknown>)
				.eventSourceMapping
			const mapping = transformed(transform)
			const plain = {
				...args,
			}
			delete plain.transform
			add(
				{
					args: {
						...(resolve(plain) as Record<string, unknown>),
						...mapping.args,
						function: consumer.record.id,
						queue: this.record.id,
					},
					dependsOn: mapping.dependsOn,
					id: `${this.record.id}Mapping`,
					type: 'sst:QueueSubscription',
				},
				'mapping',
			)
		}
	}

	class Bus extends Resource {
		constructor(id: string, args: Record<string, unknown> = {}) {
			const transform = (args.transform ?? {}) as Record<string, unknown>
			const ran = transformed(transform.bus)
			const record: Recorded = {
				args: ran.args,
				dependsOn: [],
				id,
				type: 'sst:Bus',
			}
			resources.push(record)
			super(record, String(ran.args.name ?? id))
		}

		static get(id: string, name: string) {
			return new Bus(id, {
				transform: {
					bus: (args: Record<string, unknown>) => {
						args.name = name
					},
				},
			})
		}

		subscribe(id: string, fnArgs: Record<string, unknown>, args = {}) {
			const target = fn(id, fnArgs)
			subscription('sst:BusSubscription', `${id}Rule`, target, args)
		}

		subscribeQueue(id: string, queue: Resource, args = {}) {
			subscription('sst:BusQueueSubscription', `${id}Rule`, queue, args)
		}
	}

	class Bucket extends Resource {
		constructor(id: string, args: Record<string, unknown>) {
			const transform = (args.transform ?? {}) as Record<string, unknown>
			const ran = transformed(transform.bucket)
			const record: Recorded = {
				args: ran.args,
				dependsOn: [],
				id,
				type: 'sst:Bucket',
			}
			resources.push(record)
			super(record, String(ran.args.bucket))
		}
	}

	const plain = (type: string) =>
		class extends Resource {
			constructor(
				id: string,
				args: Record<string, unknown>,
				options: {
					dependsOn?: Resource[]
					import?: string
					retainOnDelete?: boolean
				} = {},
			) {
				const record: Recorded = {
					args: resolve(args) as Record<string, unknown>,
					dependsOn: (options.dependsOn ?? []).map((item) => item.record.id),
					id,
					...(options.import !== undefined && {
						import: options.import,
					}),
					...(options.retainOnDelete !== undefined && {
						retainOnDelete: options.retainOnDelete,
					}),
					type,
				}
				resources.push(record)
				super(record, String(record.args.name ?? id))
			}
		}

	const sst = {
		aws: {
			Bucket,
			Bus,
			Function: class extends Resource {
				constructor(id: string, args: Record<string, unknown>) {
					const made = fn(id, args)
					super(made.record, String(made.record.args.name))
				}
			},
			Queue,
		},
	}
	const aws = {
		dynamodb: {
			Table: plain('aws:dynamodb:Table'),
		},
		getCallerIdentityOutput: () => ({
			accountId: new Output('123456789012'),
		}),
		getRegionOutput: () => ({
			region: new Output('us-east-1'),
		}),
		iam: {
			Role: plain('aws:iam:Role'),
			RolePolicy: plain('aws:iam:RolePolicy'),
		},
		lambda: {
			EventSourceMapping: plain('aws:lambda:EventSourceMapping'),
		},
		s3: {
			BucketNotification: plain('aws:s3:BucketNotification'),
		},
		scheduler: {
			Schedule: plain('aws:scheduler:Schedule'),
		},
		ssm: {
			getParameterOutput: (args: { name: string }) => ({
				value: new Output(
					args.name.endsWith('_SUBNETS') ||
						args.name.endsWith('_SECURITY_GROUPS')
						? 'subnet-a, subnet-b'
						: `ssm:${args.name}`,
				),
				version: new Output(7),
			}),
			Parameter: plain('aws:ssm:Parameter'),
		},
	}
	const $util = {
		all: (values: unknown[]) => new Output(values.map(resolve)),
		secret: (value: unknown) => value,
	}
	const $interpolate = (strings: TemplateStringsArray, ...values: unknown[]) =>
		new Output(
			strings.reduce(
				(text, part, index) =>
					`${text}${part}${index < values.length ? String(resolve(values[index])) : ''}`,
				'',
			),
		)
	const $jsonStringify = (value: unknown) =>
		new Output(JSON.stringify(resolve(value)))

	const importLine = new RegExp(`import \\{([^}]*)\\} from '${NAMES_MODULE}'`)
	const javascript = stripTypeScriptTypes(source)
		.replace(importLine, 'const {$1} = names')
		.replace('export function workers', 'function workers')
	const run = new Function(
		'sst',
		'aws',
		'$app',
		'$dev',
		'$util',
		'$interpolate',
		'$jsonStringify',
		'names',
		'process',
		`${javascript}\nreturn workers()`,
	)
	const output = resolve(
		run(
			sst,
			aws,
			{
				stage: options.stage,
			},
			options.dev ?? false,
			$util,
			$interpolate,
			$jsonStringify,
			names,
			{
				env: options.env ?? {},
			},
		),
	)

	return {
		byId: (id) => {
			const found = resources.filter((item) => item.id === id)
			if (found.length !== 1) {
				throw new Error(`${found.length} resources with id ${id}`)
			}
			return found[0]
		},
		of: (type) => resources.filter((item) => item.type === type),
		output,
		resources,
	}
}
