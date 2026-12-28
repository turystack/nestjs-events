import { describe, expect, it } from 'vitest'

import { runStack } from '@/infra/infra.render.harness.js'

/** A stack's body, as the renderer wraps it. */
const stack = (body: string) => `export function workers() {\n${body}\n}`

describe('runStack', () => {
	it('records a resource with no transform by its arguments alone', () => {
		const run = runStack(
			stack(`
				const bus = new sst.aws.Bus('Bus')
				const queue = new sst.aws.Queue('Jobs', { fifo: true })
				new sst.aws.Bucket('Files', {})
				new sst.aws.Function('Notify', { handler: 'dist/notify.handler' })
				bus.subscribe('OnOrder', { handler: 'dist/order.handler' })
				bus.subscribeQueue('OnPaid', queue)
				queue.subscribe({ handler: 'dist/jobs.handler' }, { batch: { size: 5 } })
				return { bus: bus.name }
			`),
			{
				stage: 'dev',
			},
		)

		expect(run.output).toEqual({
			bus: 'Bus',
		})
		expect(run.byId('Jobs')).toEqual({
			args: {
				fifo: true,
			},
			dependsOn: [],
			id: 'Jobs',
			retainOnDelete: undefined,
			type: 'sst:Queue',
		})
		expect(run.byId('OnOrderRule').args.target).toBe('OnOrder')
		expect(run.byId('OnPaidRule').args.target).toBe('Jobs')
		expect(run.byId('JobsMapping').args).toEqual({
			batch: {
				size: 5,
			},
			function: 'JobsConsumer',
			queue: 'Jobs',
		})
		expect(run.of('sst:Function').map((item) => item.id)).toEqual([
			'Notify',
			'OnOrder',
			'JobsConsumer',
		])
	})

	it('records what the transforms set, and what a plain resource adopts, keeps and waits for', () => {
		const run = runStack(
			stack(`
				const role = new aws.iam.Role('Role', { name: 'dev-acme-role' })
				new aws.dynamodb.Table('Table', { hashKey: 'id' }, {
					dependsOn: [role],
					import: 'dev-acme-table',
					retainOnDelete: true,
				})
				new sst.aws.Queue('Jobs', {
					transform: {
						queue: (args, options) => {
							args.name = 'dev-acme-jobs'
							options.dependsOn = [role]
							options.retainOnDelete = true
						},
					},
				})
				return { arn: role.arn }
			`),
			{
				stage: 'dev',
			},
		)

		expect(run.output).toEqual({
			arn: 'arn:aws:iam::123456789012:role/dev-acme-role',
		})
		expect(run.byId('Table')).toEqual({
			args: {
				hashKey: 'id',
			},
			dependsOn: [
				'Role',
			],
			id: 'Table',
			import: 'dev-acme-table',
			retainOnDelete: true,
			type: 'aws:dynamodb:Table',
		})
		expect(run.byId('Jobs')).toMatchObject({
			args: {
				name: 'dev-acme-jobs',
			},
			dependsOn: [
				'Role',
			],
			retainOnDelete: true,
		})
	})

	it('shows the stack only the stage, the mode and the environment it was given', () => {
		const source = stack(
			'return { dev: $dev, home: process.env.HOME, key: process.env.KEY, stage: $app.stage }',
		)

		expect(
			runStack(source, {
				stage: 'dev',
			}).output,
		).toEqual({
			dev: false,
			home: undefined,
			key: undefined,
			stage: 'dev',
		})
		expect(
			runStack(source, {
				dev: true,
				env: {
					KEY: 'value',
				},
				stage: 'local',
			}).output,
		).toMatchObject({
			dev: true,
			key: 'value',
			stage: 'local',
		})
	})

	it('refuses an id the stack has not created exactly once', () => {
		const run = runStack(
			stack(`
				new sst.aws.Bucket('Files', {})
				new sst.aws.Bucket('Files', {})
			`),
			{
				stage: 'dev',
			},
		)

		expect(() => run.byId('Files')).toThrow('2 resources with id Files')
		expect(() => run.byId('Other')).toThrow('0 resources with id Other')
	})
})
