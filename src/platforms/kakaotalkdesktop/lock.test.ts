import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileLock } from './lock'

describe('FileLock', () => {
  const dirs: string[] = []
  const lockPath = () => {
    const dir = mkdtempSync(join(tmpdir(), 'kd-lock-'))
    dirs.push(dir)
    return join(dir, 'x.lock')
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })
  const neverWait = async () => {
    throw new Error('should not wait')
  }

  it('waits while a live process holds the lock', async () => {
    const path = lockPath()
    writeFileSync(path, String(process.pid))
    let waits = 0
    const lock = new FileLock(path, {
      waitMs: 60_000,
      pollMs: 10,
      sleep: async () => {
        waits++
        rmSync(path) // the holder lets go
      },
    })
    const release = await lock.acquire()
    expect(waits).toBe(1)
    expect(readFileSync(path, 'utf8')).toBe(String(process.pid))
    release()
    expect(existsSync(path)).toBe(false)
  })

  it('takes over a lock whose process is gone', async () => {
    const path = lockPath()
    writeFileSync(path, '999999999')
    const release = await new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait }).acquire()
    expect(readFileSync(path, 'utf8')).toBe(String(process.pid))
    release()
  })

  it('gives up with busy after waitMs', async () => {
    const path = lockPath()
    writeFileSync(path, String(process.pid))
    let t = 0
    const lock = new FileLock(path, {
      waitMs: 100,
      pollMs: 10,
      now: () => t,
      sleep: async (ms) => {
        t += ms
      },
    })
    await expect(lock.acquire()).rejects.toMatchObject({ code: 'busy' })
    expect(readFileSync(path, 'utf8')).toBe(String(process.pid))
  })

  it('releases after the callback even when it throws', async () => {
    const path = lockPath()
    const lock = new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait })
    await expect(
      lock.withLock(() => {
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(existsSync(path)).toBe(false)
  })
})
