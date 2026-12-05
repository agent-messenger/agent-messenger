import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { z } from 'zod'

import { getConfigDir } from '@/shared/utils/config-dir'

import { FileLock } from './lock'
import { KakaoDesktopError } from './types'

/**
 * Pacing for a real person's account. The desktop app is driven like a person
 * would drive it: one action at a time with a pause in between, and a hard cap
 * on how many messages leave the account per hour and per day. The caps are
 * persisted so separate CLI invocations share them.
 */

export interface PacingOptions {
  /** Minimum pause between two UI actions, ms. */
  minActionGapMs: number
  /** Extra random pause added on top, ms. */
  jitterMs: number
  maxSendsPerHour: number
  maxSendsPerDay: number
  /** Minimum gap between two sends, ms. */
  minSendGapMs: number
}

export const DEFAULT_PACING: PacingOptions = {
  minActionGapMs: 400,
  jitterMs: 500,
  maxSendsPerHour: 10,
  maxSendsPerDay: 40,
  minSendGapMs: 20_000,
}

export type Sleep = (ms: number) => Promise<void>
export const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export class ActionPacer {
  private last = 0

  constructor(
    private readonly opts: Pick<PacingOptions, 'minActionGapMs' | 'jitterMs'> = DEFAULT_PACING,
    private readonly sleep: Sleep = realSleep,
    private readonly now: () => number = Date.now,
    private readonly random: () => number = Math.random,
  ) {}

  /** Wait until the next action may run. */
  async beforeAction(): Promise<void> {
    const gap = this.opts.minActionGapMs + Math.round(this.random() * this.opts.jitterMs)
    const wait = this.last + gap - this.now()
    if (wait > 0) await this.sleep(wait)
    this.last = this.now()
  }
}

const ledgerSchema = z.object({ sends: z.array(z.number()) })

const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000

export function defaultLedgerPath(): string {
  return join(getConfigDir(), 'kakaotalk-desktop', 'send-ledger.json')
}

export interface SendLimiterOptions {
  caps?: Pick<PacingOptions, 'maxSendsPerHour' | 'maxSendsPerDay' | 'minSendGapMs'>
  path?: string
  now?: () => number
  /** Used while waiting for another process to finish with the ledger. */
  sleep?: Sleep
}

export class SendLimiter {
  private readonly caps: Pick<PacingOptions, 'maxSendsPerHour' | 'maxSendsPerDay' | 'minSendGapMs'>
  private readonly path: string
  private readonly now: () => number
  private readonly lock: FileLock

  constructor(opts: SendLimiterOptions = {}) {
    this.caps = opts.caps ?? DEFAULT_PACING
    this.path = opts.path ?? defaultLedgerPath()
    this.now = opts.now ?? Date.now
    this.lock = new FileLock(`${this.path}.lock`, { waitMs: 10_000, pollMs: 50, sleep: opts.sleep ?? realSleep })
  }

  /**
   * Checks the caps and records the attempt in one step under the ledger lock, so two
   * sends (in this process or another) cannot both take the last slot. Throws
   * `rate_limited` when no slot is free. Pass the result to `release` if the message
   * is never submitted.
   */
  async reserve(): Promise<number> {
    return this.lock.withLock(() => {
      const t = this.now()
      const sends = this.read().filter((s) => s > t - DAY_MS)
      this.assertSlot(sends, t)
      this.write([...sends, t])
      return t
    })
  }

  /** Gives a reserved slot back; only for attempts where Enter was never pressed. */
  async release(reservation: number): Promise<void> {
    await this.lock.withLock(() => {
      const sends = this.read()
      const i = sends.indexOf(reservation)
      if (i !== -1) this.write(sends.filter((_, j) => j !== i))
    })
  }

  private assertSlot(sends: number[], t: number): void {
    const lastHour = sends.filter((s) => s > t - HOUR_MS)
    const last = sends.length > 0 ? Math.max(...sends) : 0
    if (sends.length >= this.caps.maxSendsPerDay) {
      throw new KakaoDesktopError(`Daily send cap reached (${this.caps.maxSendsPerDay}/day).`, 'rate_limited')
    }
    if (lastHour.length >= this.caps.maxSendsPerHour) {
      const waitMin = Math.ceil((Math.min(...lastHour) + HOUR_MS - t) / 60_000)
      throw new KakaoDesktopError(
        `Hourly send cap reached (${this.caps.maxSendsPerHour}/hour). Try again in ${waitMin} min.`,
        'rate_limited',
      )
    }
    if (last && t - last < this.caps.minSendGapMs) {
      const waitS = Math.ceil((last + this.caps.minSendGapMs - t) / 1000)
      throw new KakaoDesktopError(`Last send was too recent. Try again in ${waitS}s.`, 'rate_limited')
    }
  }

  /** A missing ledger is empty; an unreadable one stops sending instead of resetting the caps. */
  private read(): number[] {
    let raw: string
    try {
      raw = readFileSync(this.path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw this.unreadable((err as Error).message)
    }
    let json: unknown
    try {
      json = JSON.parse(raw)
    } catch (err) {
      if (err instanceof SyntaxError) throw this.unreadable(err.message)
      throw err
    }
    const parsed = ledgerSchema.safeParse(json)
    if (!parsed.success) throw this.unreadable('unexpected contents')
    return parsed.data.sends
  }

  private unreadable(detail: string): KakaoDesktopError {
    return new KakaoDesktopError(
      `The send ledger ${this.path} is unreadable (${detail}); refusing to send so the caps stay enforced.`,
      'ledger_unreadable',
      { suggestion: 'Check the recent sends in KakaoTalk, then fix or delete the file.' },
    )
  }

  /** Written to a temporary file and renamed over the ledger, so a crash cannot leave it truncated. */
  private write(sends: number[]): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    writeFileSync(tmp, JSON.stringify({ sends }), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}
