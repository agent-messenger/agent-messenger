import { createHash, randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { getConfigDir } from '@/shared/utils/config-dir'

import type { Sleep } from './pacing'
import { KakaoDesktopError } from './types'

/**
 * What identifies the running process with this pid beyond the pid itself, or null when no
 * process has it. On Linux that is the boot id and the process's start tick, so a pid reused
 * after a container restart (the config directory outlives the container) is a different
 * process. Elsewhere it is '' for any live process.
 */
export type ProcessStart = (pid: number) => string | null

export interface FileLockOptions {
  /** How long `acquire` waits for the current holder before it gives up with `busy`. */
  waitMs: number
  pollMs: number
  sleep: Sleep
  now?: () => number
  processStart?: ProcessStart
}

/** Held for every model-driven task, so two invocations never drive the display at once. */
export function defaultDesktopLockPath(): string {
  return join(getConfigDir(), 'kakaotalk-desktop', 'desktop.lock')
}

const holderSchema = z.object({ pid: z.number().int().positive(), start: z.string(), token: z.string() })

/**
 * A lock file shared by every process that uses the same config directory. The file names
 * its holder (pid, process start, and a token unique to this acquisition) and appears with
 * that content in one step. Only the holder removes it, and only while it still holds its
 * own content. A lock whose holder is gone (a crash) is taken over.
 */
export class FileLock {
  private readonly processStart: ProcessStart

  constructor(
    readonly path: string,
    private readonly opts: FileLockOptions,
  ) {
    this.processStart = opts.processStart ?? osProcessStart
  }

  async acquire(): Promise<() => void> {
    const now = this.opts.now ?? Date.now
    const deadline = now() + this.opts.waitMs
    let held = this.tryAcquire(this.path)
    while (held === null) {
      if (now() >= deadline) {
        throw new KakaoDesktopError(`Another agent-kakaotalk-desktop process holds ${this.path}.`, 'busy', {
          suggestion: 'Wait for it to finish, then retry.',
        })
      }
      await this.opts.sleep(this.opts.pollMs)
      held = this.tryAcquire(this.path)
    }
    const mine = held
    return () => this.release(this.path, mine)
  }

  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /** The content this call wrote to `path`, or null while someone else holds it. */
  private tryAcquire(path: string): string | null {
    mkdirSync(dirname(path), { recursive: true })
    const created = this.create(path)
    if (created !== null) return created
    const seen = readLock(path)
    if (seen === null) return this.create(path)
    if (this.alive(seen)) return null
    // Removing the stale file needs a second lock named after its exact content. Whoever holds it
    // removes the file only if it still has that content, which no newer lock can have (tokens are
    // unique). So of several contenders that saw the same dead holder, none can remove the lock
    // another one acquired after it. A taker that died holding this lock is taken over the same way.
    const breaker = `${path}.stale-${createHash('sha256').update(seen).digest('hex').slice(0, 16)}`
    const guard = this.tryAcquire(breaker)
    if (guard === null) return null
    try {
      if (readLock(path) === seen) unlinkSync(path)
    } finally {
      this.release(breaker, guard)
    }
    return this.create(path)
  }

  /** Written to a private file first and linked into place, so the lock never appears empty. */
  private create(path: string): string | null {
    const token = randomUUID()
    const content = JSON.stringify({ pid: process.pid, start: this.processStart(process.pid) ?? '', token })
    const tmp = `${path}.${token}.tmp`
    writeFileSync(tmp, content, { mode: 0o600 })
    try {
      linkSync(tmp, path)
      return content
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return null
      throw err
    } finally {
      rmSync(tmp, { force: true })
    }
  }

  /** Only another process that judged this holder dead could replace the file, and it is alive. */
  private release(path: string, mine: string): void {
    if (readLock(path) === mine) unlinkSync(path)
  }

  private alive(content: string): boolean {
    const holder = parseHolder(content)
    // Content this code did not write cannot name a live holder.
    if (holder === null) return false
    const start = this.processStart(holder.pid)
    return start !== null && (start === '' || holder.start === '' || start === holder.start)
  }
}

function readLock(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
}

function parseHolder(content: string): z.infer<typeof holderSchema> | null {
  let json: unknown
  try {
    json = JSON.parse(content)
  } catch (err) {
    if (err instanceof SyntaxError) return null
    throw err
  }
  const parsed = holderSchema.safeParse(json)
  return parsed.success ? parsed.data : null
}

const osProcessStart: ProcessStart = (pid) => {
  if (process.platform !== 'linux') return pidAlive(pid) ? '' : null
  let stat: string
  try {
    stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  }
  // Field 22 (starttime) counts from field 3, which follows the command name in parentheses.
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]
  return `${readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${ticks}`
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw err
  }
}
