import { createHash } from 'node:crypto'

import type { KakaoTalkDesktopClient } from './client'
import type { DesktopController } from './controller'
import { decodePng, fingerprint, fingerprintDistance } from './image'
import { realSleep, type Sleep } from './pacing'
import type { KakaoDesktopChat, KakaoDesktopMessage } from './types'

/**
 * Polls the screen for new KakaoTalk messages.
 *
 * Every tick takes a screenshot and compares a tiny grayscale fingerprint with
 * the previous one: no model call, no tokens. Only when the screen changed (a
 * new row, a badge, a toast) or the heartbeat is due does it ask the model for
 * the unread chats, and then read each of them.
 */

export interface WatchOptions {
  intervalMs: number
  /** Ask the model even without a visible change every N ticks (0 = never). */
  heartbeatTicks: number
  /** Fraction of fingerprint cells that must change to count as a change. */
  changeThreshold: number
  /** Open unread chats and emit their messages; false only reports unread rows (nothing is marked read). */
  openChats: boolean
  /** Only these chat names (empty = all). */
  chats: string[]
  /** At most this many unread messages are read per chat; more raise an `overflow` event. */
  maxMessagesPerChat: number
}

export const DEFAULT_WATCH: WatchOptions = {
  intervalMs: 30_000,
  heartbeatTicks: 20,
  changeThreshold: 0.004,
  openChats: true,
  chats: [],
  maxMessagesPerChat: 10,
}

/**
 * Already-read bubbles read again in front of the unread ones. They anchor the new
 * read to the previous one, so a repeated identical message still counts as new.
 */
const CONTEXT_MESSAGES = 2

export type WatchEvent =
  | { type: 'unread'; chat: KakaoDesktopChat }
  | { type: 'message'; chat: string; message: KakaoDesktopMessage }
  /** More unread messages than `maxMessagesPerChat`: the older ones were not read and are now marked read. */
  | { type: 'overflow'; chat: string; unread: number; read: number }
  | { type: 'error'; error: string; code?: string; chat?: string }

function errorEvent(err: unknown, chat?: string): WatchEvent {
  return {
    type: 'error',
    error: (err as Error).message,
    code: (err as { code?: string }).code,
    ...(chat === undefined ? {} : { chat }),
  }
}

/** The longest run at the end of `prev` that starts `next`: the bubbles both reads share. */
function overlap(prev: readonly string[], next: readonly string[]): number {
  for (let k = Math.min(prev.length, next.length); k > 0; k--) {
    if (prev.slice(prev.length - k).every((key, i) => key === next[i])) return k
  }
  return 0
}

export function messageKey(chat: string, m: KakaoDesktopMessage): string {
  return createHash('sha1')
    .update(`${chat}\u0000${m.sender}\u0000${m.text}\u0000${m.time ?? ''}`)
    .digest('hex')
    .slice(0, 16)
}

export class KakaoDesktopWatcher {
  private last: Uint8Array | null = null
  private ticks = 0
  /** Per chat, the message keys of the last read, oldest first. */
  private readonly lastRead = new Map<string, string[]>()
  private stopped = false
  private wake: () => void = () => {}
  private readonly stopRequested = new Promise<void>((resolve) => {
    this.wake = resolve
  })

  constructor(
    private readonly client: Pick<KakaoTalkDesktopClient, 'unreadChats' | 'readChat'>,
    private readonly desktop: Pick<DesktopController, 'screenshot'>,
    private readonly opts: WatchOptions = DEFAULT_WATCH,
    private readonly sleep: Sleep = realSleep,
  ) {}

  /** Ends `run` after the current tick; a pending sleep ends at once. */
  stop(): void {
    this.stopped = true
    this.wake()
  }

  get stopping(): boolean {
    return this.stopped
  }

  /** One poll. Returns the events it produced (empty when nothing changed); failures become error events. */
  async tick(): Promise<WatchEvent[]> {
    this.ticks++
    let fp: Uint8Array
    try {
      fp = fingerprint(decodePng(await this.desktop.screenshot()))
    } catch (err) {
      return [errorEvent(err)]
    }
    const changed = this.last === null || fingerprintDistance(this.last, fp) >= this.opts.changeThreshold
    const heartbeat = this.opts.heartbeatTicks > 0 && this.ticks % this.opts.heartbeatTicks === 0
    if (!changed && !heartbeat) return []

    const events: WatchEvent[] = []
    const wanted = (name: string) => this.opts.chats.length === 0 || this.opts.chats.some((c) => c === name)
    let unread: KakaoDesktopChat[] = []
    try {
      unread = (await this.client.unreadChats()).filter((c) => wanted(c.name))
    } catch (err) {
      events.push(errorEvent(err))
    }
    for (const chat of unread) {
      events.push({ type: 'unread', chat })
      if (!this.opts.openChats) continue
      try {
        events.push(...(await this.readNew(chat)))
      } catch (err) {
        events.push(errorEvent(err, chat.name))
      }
    }
    // Fingerprint after our own clicks settled, so reading a chat is not seen as a new change.
    try {
      this.last = fingerprint(decodePng(await this.desktop.screenshot()))
    } catch (err) {
      this.last = null
      events.push(errorEvent(err))
    }
    return events
  }

  private async readNew(chat: KakaoDesktopChat): Promise<WatchEvent[]> {
    const unread = Math.max(chat.unread, 1)
    const limit = Math.min(this.opts.maxMessagesPerChat, unread + CONTEXT_MESSAGES)
    const events: WatchEvent[] = []
    if (unread > this.opts.maxMessagesPerChat) {
      events.push({ type: 'overflow', chat: chat.name, unread, read: this.opts.maxMessagesPerChat })
    }
    const messages = await this.client.readChat(chat.name, limit)
    const keys = messages.map((m) => messageKey(chat.name, m))
    const prev = this.lastRead.get(chat.name)
    this.lastRead.set(chat.name, keys)
    // Without an anchor in the previous read, trust the badge for how many are new.
    const shared = prev === undefined ? 0 : overlap(prev, keys)
    const fresh = shared > 0 ? messages.length - shared : Math.min(unread, messages.length)
    for (const message of messages.slice(messages.length - fresh)) {
      if (message.sender !== 'me') events.push({ type: 'message', chat: chat.name, message })
    }
    return events
  }

  async run(onEvent: (e: WatchEvent) => void): Promise<void> {
    while (!this.stopped) {
      for (const e of await this.tick()) onEvent(e)
      if (!this.stopped) await Promise.race([this.sleep(this.opts.intervalMs), this.stopRequested])
    }
  }
}
