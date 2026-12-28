import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
	isLiveEnvironment,
	loadLiveEnvironment,
} from '@/workers/workers.live.js'

let root: string
let app: string

beforeEach(() => {
	root = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-live-'))
	app = path.join(root, 'apps', 'workers')
	mkdirSync(app, {
		recursive: true,
	})
	writeFileSync(
		path.join(root, 'pnpm-workspace.yaml'),
		"packages: ['apps/*']\n",
	)
	writeFileSync(
		path.join(root, '.env'),
		'DATABASE_URL=postgres://localhost:5432/acme\nEVENT_BUS_NAME=local\nREDIS_URL=redis://localhost:6379\n',
	)
})

afterEach(() => {
	rmSync(root, {
		force: true,
		recursive: true,
	})
})

describe('loadLiveEnvironment', () => {
	it('reads the root .env when SST_DEV is set, keeping the keys SST set', () => {
		const environment: NodeJS.ProcessEnv = {
			EVENT_BUS_NAME: 'joao-acme-bus',
			SST_DEV: 'true',
		}

		expect(loadLiveEnvironment(environment, app)).toBe(path.join(root, '.env'))
		expect(environment).toEqual({
			DATABASE_URL: 'postgres://localhost:5432/acme',
			EVENT_BUS_NAME: 'joao-acme-bus',
			REDIS_URL: 'redis://localhost:6379',
			SST_DEV: 'true',
		})
	})

	it.each([
		undefined,
		'',
		'false',
	])('reads nothing when SST_DEV is %j: a deployed function', (value) => {
		const environment: NodeJS.ProcessEnv = {
			...(value !== undefined && {
				SST_DEV: value,
			}),
		}

		expect(loadLiveEnvironment(environment, app)).toBeUndefined()
		expect(environment.DATABASE_URL).toBeUndefined()
	})

	it('never reads an AWS_* key: the emulator endpoint and keys stay off a Live function', () => {
		writeFileSync(
			path.join(root, '.env'),
			'DATABASE_URL=postgres://localhost:5432/acme\nAWS_ENDPOINT_URL=http://127.0.0.1:4566\nAWS_ACCESS_KEY_ID=test\nAWS_REGION=us-east-1\n',
		)
		const environment: NodeJS.ProcessEnv = {
			SST_DEV: 'true',
		}

		loadLiveEnvironment(environment, app)

		expect(environment).toEqual({
			DATABASE_URL: 'postgres://localhost:5432/acme',
			SST_DEV: 'true',
		})
	})

	it('reads nothing outside a workspace, or without a root .env', () => {
		rmSync(path.join(root, '.env'))
		const environment: NodeJS.ProcessEnv = {
			SST_DEV: 'true',
		}

		expect(loadLiveEnvironment(environment, app)).toBeUndefined()
		expect(loadLiveEnvironment(environment, os.tmpdir())).toBeUndefined()
		expect(Object.keys(environment)).toEqual([
			'SST_DEV',
		])
	})
})

describe('isLiveEnvironment', () => {
	it('is true when sst dev runs the handler here', () => {
		expect(
			isLiveEnvironment({
				SST_DEV: 'true',
			}),
		).toBe(true)
	})

	it.each([
		undefined,
		'',
		'false',
	])('is false when SST_DEV is %j: a deployed function', (value) => {
		expect(
			isLiveEnvironment({
				...(value !== undefined && {
					SST_DEV: value,
				}),
			}),
		).toBe(false)
	})
})
