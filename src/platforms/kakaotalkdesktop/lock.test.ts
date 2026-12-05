import { afterEach, describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileLock, type ProcessStart } from './lock'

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
  const holder = (pid: number, start = '', token = 't') => JSON.stringify({ pid, start, token })
  const DEAD = 4242
  /** Pid DEAD runs no process; every other pid is this one, started at `start`. */
  const startsAt =
    (start: string): ProcessStart =>
    (pid) =>
      pid === DEAD ? null : start
  const holderPid = (path: string) => JSON.parse(readFileSync(path, 'utf8')).pid

  it('waits while a live process holds the lock', async () => {
    const path = lockPath()
    writeFileSync(path, holder(process.pid))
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
    expect(holderPid(path)).toBe(process.pid)
    release()
    expect(readdirSync(join(path, '..'))).toEqual([])
  })

  it('takes over a lock whose process is gone', async () => {
    const path = lockPath()
    writeFileSync(path, holder(999_999_999))
    const release = await new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait }).acquire()
    expect(holderPid(path)).toBe(process.pid)
    release()
  })

  it('takes over a lock whose pid now belongs to a process started later', async () => {
    const path = lockPath()
    writeFileSync(path, holder(process.pid, 'boot-a:100'))
    const lock = new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait, processStart: startsAt('boot-a:900') })
    const release = await lock.acquire()
    expect(JSON.parse(readFileSync(path, 'utf8')).start).toBe('boot-a:900')
    release()
  })

  it('gives up with busy after waitMs', async () => {
    const path = lockPath()
    writeFileSync(path, holder(process.pid))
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
    expect(readFileSync(path, 'utf8')).toBe(holder(process.pid))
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

  it('does not remove a lock that another holder took over', async () => {
    const path = lockPath()
    const release = await new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait }).acquire()
    writeFileSync(path, holder(process.pid, '', 'next'))
    release()
    expect(readFileSync(path, 'utf8')).toBe(holder(process.pid, '', 'next'))
  })

  it('never removes the lock a competing recovery acquired from the same dead holder', async () => {
    const path = lockPath()
    writeFileSync(path, holder(DEAD))
    const first = new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait, processStart: startsAt('') })
    let firstHolds: Promise<() => void> | undefined
    // The second contender has read the dead holder's file; the first completes its takeover now.
    const second = new FileLock(path, {
      waitMs: 0,
      pollMs: 10,
      sleep: neverWait,
      processStart: (pid) => {
        if (pid === DEAD) firstHolds ??= first.acquire()
        return startsAt('')(pid)
      },
    })
    await expect(second.acquire()).rejects.toMatchObject({ code: 'busy' })
    const won = readFileSync(path, 'utf8')
    expect(JSON.parse(won).token).not.toBe('t')
    const release = await firstHolds!
    expect(readFileSync(path, 'utf8')).toBe(won)
    release()
    expect(readdirSync(join(path, '..'))).toEqual([])
  })

  it('finishes a takeover whose taker died before removing the stale lock', async () => {
    const path = lockPath()
    const stale = holder(DEAD)
    writeFileSync(path, stale)
    const breaker = `${path}.stale-${createHash('sha256').update(stale).digest('hex').slice(0, 16)}`
    writeFileSync(breaker, holder(DEAD, '', 'taker'))
    const lock = new FileLock(path, { waitMs: 0, pollMs: 10, sleep: neverWait, processStart: startsAt('') })
    const release = await lock.acquire()
    expect(holderPid(path)).toBe(process.pid)
    release()
    expect(readdirSync(join(path, '..'))).toEqual([])
  })
})
