import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { InfraError } from '@/infra/infra.errors.js'
import {
	acquireLocalLock,
	isProcessAlive,
	localLockPath,
} from '@/infra/infra.local.lock.js'

const ENDPOINT = 'http://127.0.0.1:4566'
let directory: string

beforeEach(() => {
	directory = mkdtempSync(path.join(os.tmpdir(), 'nestjs-events-lock-'))
})

afterEach(() => {
	rmSync(directory, {
		force: true,
		recursive: true,
	})
})

const take = (pid: number, isAlive: (pid: number) => boolean) =>
	acquireLocalLock({
		directory,
		endpoint: ENDPOINT,
		isAlive,
		pid,
		workingDirectory: `/project-${pid}`,
	})

describe('acquireLocalLock — one nestjs-events local per emulator', () => {
	it('names the lock by the endpoint: one emulator, one lock', () => {
		expect(localLockPath(ENDPOINT, directory)).toBe(
			localLockPath(ENDPOINT, directory),
		)
		expect(localLockPath(ENDPOINT, directory)).not.toBe(
			localLockPath('http://127.0.0.1:4567', directory),
		)
	})

	it('refuses a second run while the first is alive, and lets it in once released', () => {
		const first = take(100, () => true)
		expect(JSON.parse(readFileSync(first.path, 'utf8'))).toMatchObject({
			pid: 100,
			workingDirectory: '/project-100',
		})
		expect(() => take(200, () => true)).toThrow(InfraError)
		expect(() => take(200, () => true)).toThrow(
			/Another nestjs-events local is running on http:\/\/127\.0\.0\.1:4566 \(pid 100, since .*, in \/project-100\)/,
		)
		first.release()
		expect(existsSync(first.path)).toBe(false)
		const second = take(200, () => true)
		second.release()
	})

	it('takes over a lock whose run is gone', () => {
		take(100, () => true)
		const second = take(200, (pid) => pid !== 100)
		expect(JSON.parse(readFileSync(second.path, 'utf8')).pid).toBe(200)
	})

	it('never removes a lock another run took over', () => {
		const first = take(100, () => true)
		// 100 died; 200 took the lock over
		take(200, (pid) => pid !== 100)
		first.release()
		expect(JSON.parse(readFileSync(first.path, 'utf8')).pid).toBe(200)
	})

	it('treats an unreadable lock as held while it is fresh, stale once old', () => {
		const file = localLockPath(ENDPOINT, directory)
		writeFileSync(file, '')
		expect(() => take(200, () => true)).toThrow(/is starting/)
		const old = new Date(Date.now() - 60_000)
		utimesSync(file, old, old)
		const lock = take(200, () => true)
		expect(JSON.parse(readFileSync(lock.path, 'utf8')).pid).toBe(200)
	})

	it('reads a process as alive by signal 0', () => {
		expect(isProcessAlive(process.pid)).toBe(true)
		expect(isProcessAlive(2 ** 22 + 17)).toBe(false)
	})
})
