import { createHash } from 'node:crypto'
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { InfraError } from '@/infra/infra.errors.js'

/**
 * One `nestjs-events local` per emulator at a time. Two runs side by side
 * race: one's prune removes the function the other just created, and both
 * delete and rebuild the same `dist`. The lock is a file in the system's
 * temp directory, named by the endpoint, holding the pid of the run that
 * took it; a lock whose pid is no longer running is stale and taken over.
 */

/** What the lock file holds. */
type LockOwner = {
	pid: number
	startedAt: string
	workingDirectory: string
}

/** A lock file this young with no readable owner is being written: held. */
const UNREADABLE_GRACE_MILLISECONDS = 10_000

/** Whether `pid` is a running process (`EPERM`: running, someone else's). */
export function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0)
		return true
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM'
	}
}

/** The lock file of an emulator endpoint. */
export function localLockPath(endpoint: string, directory = os.tmpdir()) {
	const key = createHash('sha256').update(endpoint).digest('hex').slice(0, 16)
	return path.join(directory, `turystack-nestjs-events-local-${key}.lock`)
}

function readOwner(file: string): LockOwner | undefined {
	try {
		const owner = JSON.parse(readFileSync(file, 'utf8')) as LockOwner
		return Number.isInteger(owner.pid) ? owner : undefined
	} catch {
		return undefined
	}
}

/**
 * Takes the emulator's lock, or throws an {@link InfraError} naming the run
 * that holds it. `release` removes the file only while it is still this
 * run's.
 */
export function acquireLocalLock(input: {
	endpoint: string
	workingDirectory: string
	/** Where the lock file lives; the system's temp directory by default. */
	directory?: string
	pid?: number
	isAlive?: (pid: number) => boolean
	now?: () => number
}): {
	path: string
	release: () => void
} {
	const file = localLockPath(input.endpoint, input.directory)
	const pid = input.pid ?? process.pid
	const isAlive = input.isAlive ?? isProcessAlive
	const now = input.now ?? Date.now
	const owner: LockOwner = {
		pid,
		startedAt: new Date(now()).toISOString(),
		workingDirectory: input.workingDirectory,
	}
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			writeFileSync(file, JSON.stringify(owner), {
				flag: 'wx',
			})
			return {
				path: file,
				release: () => {
					if (readOwner(file)?.pid === pid) {
						rmSync(file, {
							force: true,
						})
					}
				},
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw error
			}
		}
		const holder = readOwner(file)
		if (!holder) {
			let age = Number.POSITIVE_INFINITY
			try {
				age = now() - statSync(file).mtimeMs
			} catch {
				// gone between the two calls: try again
			}
			if (age < UNREADABLE_GRACE_MILLISECONDS) {
				throw new InfraError(
					`Another nestjs-events local is starting on ${input.endpoint} — wait for it, or delete ${file} if no run is going on`,
				)
			}
		} else if (holder.pid !== pid && isAlive(holder.pid)) {
			throw new InfraError(
				`Another nestjs-events local is running on ${input.endpoint} (pid ${holder.pid}, since ${holder.startedAt}, in ${holder.workingDirectory}) — two runs at once would prune each other's resources. Wait for it or stop it; delete ${file} only if that pid is not a local run`,
			)
		}
		// stale: its run is gone
		rmSync(file, {
			force: true,
		})
	}
	throw new InfraError(
		`Could not take the lock ${file} — another run keeps taking it`,
	)
}
