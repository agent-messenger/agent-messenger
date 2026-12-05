import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getConfigDir } from '@/shared/utils/config-dir'

import type { Sleep } from './pacing'
import { KakaoDesktopError } from './types'

export interface FileLockOptions {
  /** How long `acquire` waits for the current holder before it gives up with `busy`. */
  waitMs: number
  pollMs: number
  sleep: Sleep
  now?: () => number
}

/** Held for every model-driven task, so two invocations never drive the display at once. */
export function defaultDesktopLockPath(): string {
  return join(getConfigDir(), 'kakaotalk-desktop', 'desktop.lock')
}

/**
 * A lock file shared by every process that uses the same config directory. The
 * holder writes its pid into the file; a lock whose process is gone (a crash) is
 * taken over.
 */
export class FileLock {
  constructor(
    readonly path: string,
    private readonly opts: FileLockOptions,
  ) {}

  async acquire(): Promise<() => void> {
    const now = this.opts.now ?? Date.now
    const deadline = now() + this.opts.waitMs
    while (!this.tryAcquire()) {
      if (now() >= deadline) {
        throw new KakaoDesktopError(`Another agent-kakaotalk-desktop process holds ${this.path}.`, 'busy', {
          suggestion: 'Wait for it to finish, then retry.',
        })
      }
      await this.opts.sleep(this.opts.pollMs)
    }
    return () => rmSync(this.path, { force: true })
  }

  async withLock<T>(fn: () => T | Promise<T>): Promise<T> {
    const release = await this.acquire()
    try {
      return await fn()
    } finally {
      release()
    }
  }

  private tryAcquire(): boolean {
    mkdirSync(dirname(this.path), { recursive: true })
    if (this.tryCreate()) return true
    if (holderAlive(this.path)) return false
    rmSync(this.path, { force: true })
    return this.tryCreate()
  }

  private tryCreate(): boolean {
    try {
      writeFileSync(this.path, String(process.pid), { flag: 'wx', mode: 0o600 })
      return true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw err
    }
  }
}

function holderAlive(path: string): boolean {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  const pid = Number(raw)
  // An empty or partial file belongs to a holder that is still writing it.
  if (!Number.isInteger(pid) || pid <= 0) return true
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
