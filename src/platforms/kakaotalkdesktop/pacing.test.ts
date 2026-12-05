import { afterEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ActionPacer, SendLimiter } from './pacing'

describe('ActionPacer', () => {
  it('waits out the gap between actions', async () => {
    let t = 1000
    const waits: number[] = []
    const pacer = new ActionPacer(
      { minActionGapMs: 400, jitterMs: 0 },
      async (ms) => {
        waits.push(ms)
        t += ms
      },
      () => t,
      () => 0,
    )
    await pacer.beforeAction()
    t += 100
    await pacer.beforeAction()
    expect(waits).toEqual([300])
  })
})

describe('SendLimiter', () => {
  const dirs: string[] = []
  const ledger = () => {
    const dir = mkdtempSync(join(tmpdir(), 'kd-'))
    dirs.push(dir)
    return join(dir, 'ledger.json')
  }
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('enforces the minimum gap, the hourly and the daily cap', async () => {
    let t = 10_000_000
    const lim = new SendLimiter({
      caps: { maxSendsPerHour: 2, maxSendsPerDay: 3, minSendGapMs: 20_000 },
      path: ledger(),
      now: () => t,
    })
    await lim.reserve()
    t += 5_000
    await expect(lim.reserve()).rejects.toThrow(/too recent/)
    t += 20_000
    await lim.reserve()
    t += 60_000
    await expect(lim.reserve()).rejects.toThrow(/Hourly/)
    t += 3_600_000
    await lim.reserve()
    t += 60_000
    await expect(lim.reserve()).rejects.toThrow(/Daily/)
  })

  it('shares state across instances through the ledger file', async () => {
    const path = ledger()
    const caps = { maxSendsPerHour: 1, maxSendsPerDay: 10, minSendGapMs: 0 }
    await new SendLimiter({ caps, path, now: () => 50_000_000 }).reserve()
    await expect(new SendLimiter({ caps, path, now: () => 50_001_000 }).reserve()).rejects.toMatchObject({
      code: 'rate_limited',
    })
  })

  it('gives only one of two concurrent contenders the last slot', async () => {
    const path = ledger()
    const caps = { maxSendsPerHour: 1, maxSendsPerDay: 10, minSendGapMs: 0 }
    const results = await Promise.allSettled([
      new SendLimiter({ caps, path }).reserve(),
      new SendLimiter({ caps, path }).reserve(),
    ])
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(JSON.parse(readFileSync(path, 'utf8')).sends).toHaveLength(1)
  })

  it('gives a released slot back', async () => {
    const lim = new SendLimiter({ caps: { maxSendsPerHour: 1, maxSendsPerDay: 10, minSendGapMs: 0 }, path: ledger() })
    await lim.release(await lim.reserve())
    await lim.reserve()
  })

  it('refuses to send when the ledger is corrupt instead of resetting the caps', async () => {
    const path = ledger()
    writeFileSync(path, '{"sends": [1, 2')
    const lim = new SendLimiter({ path })
    await expect(lim.reserve()).rejects.toMatchObject({ code: 'ledger_unreadable' })
    writeFileSync(path, '{"sends": "many"}')
    await expect(lim.reserve()).rejects.toMatchObject({ code: 'ledger_unreadable' })
    expect(readFileSync(path, 'utf8')).toBe('{"sends": "many"}')
  })

  it('writes the ledger through a temporary file', async () => {
    const path = ledger()
    await new SendLimiter({ path }).reserve()
    expect(readdirSync(join(path, '..'))).toEqual(['ledger.json'])
    expect(existsSync(`${path}.lock`)).toBe(false)
  })
})
