import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { getConfigDir } from '@/shared/utils/config-dir'

import type { KakaoDesktopChat, KakaoDesktopChatKind, KakaoDesktopMessage } from './types'

/** A message as kept in the inbox ledger: what was read, and when it was first seen. */
export interface LedgerMessage extends KakaoDesktopMessage {
  seen_at: string
}

export interface InboxRow extends KakaoDesktopChat {
  /** New activity since the previous look at the list. */
  changed: boolean
}

export interface MergeResult {
  /** Messages read now that were not in the ledger before. */
  new: LedgerMessage[]
  /** Ledger messages after the reported cursor (`ack`), oldest first. */
  unreported: LedgerMessage[]
  /** The read did not overlap what the ledger held, so messages in between may be missing. */
  gap: boolean
}

export interface ChatLedger {
  chat: string
  kind: KakaoDesktopChatKind | null
  /** The chat's row the last time the list was read. */
  row: { last_message: string | null; time: string | null; unread: number; checked_at: string } | null
  messages: LedgerMessage[]
  /** How many messages (from the start) were already reported to the owner. */
  reported: number
  reported_at: string | null
}

interface ChatRecord {
  kind?: KakaoDesktopChatKind
  row?: ChatLedger['row']
  messages: LedgerMessage[]
  reported: number
  reported_at?: string
}

interface InboxFile {
  version: 1
  /** Keyed by chatKey; a prototype-less object, so a chat named "constructor" or "__proto__" is an ordinary key. */
  chats: Record<string, ChatRecord>
}

/** Bubbles from the ledger's end that a new read must contain to count as a continuation. */
const ANCHOR = 3

/** Messages kept per chat. The oldest go first, and the reported cursor moves back with them. */
const KEEP = 500

export function defaultInboxPath(): string {
  return join(getConfigDir(), 'kakaotalk-desktop', 'inbox.json')
}

const norm = (s: string) =>
  s
    .normalize('NFC')
    .replace(/(\.\.\.|…)$/, '')
    .replace(/\s+/g, ' ')
    .trim()
const key = (m: KakaoDesktopMessage) => `${m.sender.trim()}\u0000${norm(m.text)}`

/** Emoji with their joiners, and the boxes the list draws for emoji it has no font for (⊠, ☒, □). */
const SYMBOLS =
  /\p{Extended_Pictographic}|\u{FE0F}|\u{200D}|\u{20E3}|[\u{22A0}\u{22A1}\u{25A0}-\u{25FF}\u{2610}-\u{2612}\u{FFFD}]/gu

/**
 * The ledger key of a chat name. The model writes a name's emoji (drawn as boxes) and a cut-off
 * name's "..." one way on one read and another way on the next; without them the key stays the same,
 * so the chat is not taken for a new one. Two chats whose names differ only in emoji or past the
 * cut share a key: the screen shows nothing that tells them apart reliably. A name with nothing
 * left (only emoji) keeps its own text as the key, so such chats do not all share "".
 */
export function chatKey(name: string): string {
  const whole = name.normalize('NFC').replace(/\s+/g, ' ').trim()
  const stripped = whole
    .replace(SYMBOLS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/(\.\.\.|…)$/, '')
    .trim()
  return stripped || whole
}

/** Text as two readings of the screen are compared: without emoji, boxes, spaces or punctuation. */
export const loose = (s: string | null) => chatKey(s ?? '').replace(/[\s\p{P}\p{S}]/gu, '')

/** The fewest letters to change, add or drop in `part` to find it somewhere in `whole`. */
function misreadWithin(whole: string, part: string): number {
  const w = [...whole]
  let prev = Array.from({ length: w.length + 1 }, () => 0)
  for (const [i, c] of [...part].entries()) {
    const cur = [i + 1]
    for (let j = 1; j <= w.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (c === w[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  return Math.min(...prev)
}

/**
 * Whether two readings of a row's preview show the same message. The model reads a preview a little
 * differently each time it looks at the list: a letter misread (드립니다/드랍니다), emoji drawn as boxes or
 * left out, punctuation, and more or less of a long preview (only its first line, or a bracketed prefix
 * skipped). One reading then sits inside the other with at most one letter in eight read differently.
 * A reading with no letters left (only emoji or punctuation, or none) matches only another such one:
 * it holds nothing that could be found inside a reading with letters.
 */
export function samePreview(a: string | null, b: string | null): boolean {
  const [x, y] = [loose(a), loose(b)]
  if (x === '' || y === '') return x === y
  const [part, whole] = x.length <= y.length ? [x, y] : [y, x]
  return misreadWithin(whole, part) <= Math.floor(part.length / 8)
}

const CLOCK = /(오전|오후|AM|PM)?\s*(\d{1,2}):(\d{2})\s*(AM|PM)?/i

/**
 * The clock time a row shows, the way the model may write it ("오후 10:53", "PM 10:53", "10:53 pm",
 * "22:53" are all 10:53 and pm), or null when the row shows "어제" or a date. `pm` is null when the
 * reading has no marker.
 */
function clock(time: string | null): { hm: string; pm: boolean | null } | null {
  const m = CLOCK.exec(time ?? '')
  if (!m) return null
  const h = Number(m[2])
  const marker = (m[1] ?? m[4])?.toUpperCase()
  const pm = h > 12 ? true : marker == null ? null : marker === '오후' || marker === 'PM'
  return { hm: `${h > 12 ? h - 12 : h}:${m[3]}`, pm }
}

/** Whether the row shows a clock time other than the stored one: a message arrived since. */
function newClock(time: string | null, before: string | null): boolean {
  const [now, then] = [clock(time), clock(before)]
  if (now == null) return false
  return then == null || now.hm !== then.hm || (now.pm != null && then.pm != null && now.pm !== then.pm)
}

/**
 * Whether a row whose name has no ledger entry is a chat the ledger has under a name read one letter
 * differently ("동호회"/"동호외"), with nothing new: same kind, time, unread count and preview.
 * `present` holds the keys of the rows read now, which are other chats.
 */
function misreadName(file: InboxFile, row: KakaoDesktopChat, present: Set<string>): boolean {
  const name = loose(row.name)
  return Object.entries(file.chats).some(([key, rec]) => {
    const other = loose(key)
    const [part, whole] = name.length <= other.length ? [name, other] : [other, name]
    return (
      !present.has(key) &&
      rec.kind === row.kind &&
      rec.row?.time === row.time &&
      rec.row.unread === row.unread &&
      whole.length - part.length <= 1 &&
      misreadWithin(whole, part) <= 1 &&
      samePreview(row.last_message, rec.row.last_message)
    )
  })
}

/**
 * Where reading continues in `read`: the index after the one place where the ledger's final
 * bubbles (ANCHOR of them, or all of a shorter ledger) appear in order, or, when the read starts
 * partway into them, after the part it starts with. -1 when neither holds, or when the tail appears
 * more than once: a short reply repeated later must not pass for the stored one and hide the
 * messages before it, so an ambiguous read counts as a gap.
 */
export function continuation(ledger: KakaoDesktopMessage[], read: KakaoDesktopMessage[]): number {
  const keys = read.map(key)
  const tail = ledger.slice(-ANCHOR).map(key)
  const runsAt = (start: number, run: string[]) => run.every((k, i) => k === keys[start + i])
  const ends = keys.flatMap((_, start) => (tail.length > 0 && runsAt(start, tail) ? [start + tail.length] : []))
  if (ends.length > 0) return ends.length === 1 ? ends[0]! : -1
  for (let m = tail.length - 1; m >= 1; m--) if (runsAt(0, tail.slice(-m))) return m
  return -1
}

/**
 * The inbox ledger of the account: per chat, its last list row, the last KEEP messages
 * read with the time each was first seen, and how far the owner has been told. It lets an
 * assistant say what is new since the last report without rereading or opening chats.
 * Only the serve process writes it (its requests run one at a time).
 */
export class InboxStore {
  constructor(
    private readonly path: string = defaultInboxPath(),
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * Stores the rows just read off the chat list and says which chats had new activity: more
   * unread, or a different last message (see samePreview) under a new clock time. A new message
   * always shows a clock time, while the same message's "PM 3:50" turns into "어제" and then a date
   * as days pass, so only a clock time other than the stored one counts. Without it a short preview
   * the model reads one letter differently on each look would count as new every time.
   */
  updateRows(rows: KakaoDesktopChat[]): InboxRow[] {
    const file = this.load()
    const checkedAt = this.now().toISOString()
    const present = new Set(rows.map((row) => chatKey(row.name)))
    const out = rows.map((row) => {
      const prev = file.chats[chatKey(row.name)]?.row
      const changed =
        prev == null
          ? row.unread > 0 && !misreadName(file, row, present)
          : row.unread > prev.unread ||
            (newClock(row.time, prev.time) && !samePreview(row.last_message, prev.last_message))
      const rec = record(file, row.name)
      if (row.kind) rec.kind = row.kind
      rec.row = { last_message: row.last_message, time: row.time, unread: row.unread, checked_at: checkedAt }
      return { ...row, changed }
    })
    this.save(file)
    return out
  }

  /** Adds the messages read from a chat window to its ledger. */
  mergeMessages(chat: string, read: KakaoDesktopMessage[]): MergeResult {
    const file = this.load()
    const rec = record(file, chat)
    const at = continuation(rec.messages, read)
    const gap = rec.messages.length > 0 && read.length > 0 && at === -1
    const seenAt = this.now().toISOString()
    const added = (at === -1 ? read : read.slice(at)).map((m) => ({ ...m, seen_at: seenAt }))
    append(rec, added)
    this.save(file)
    return { new: added, unreported: rec.messages.slice(rec.reported), gap }
  }

  /** Records a message this account sent, as already known to the owner. */
  recordSent(chat: string, text: string): void {
    const file = this.load()
    const rec = record(file, chat)
    const fullyReported = rec.reported === rec.messages.length
    append(rec, [{ sender: 'me', text, time: null, seen_at: this.now().toISOString() }])
    if (fullyReported) rec.reported = rec.messages.length
    this.save(file)
  }

  /** Marks everything in the chat's ledger as reported to the owner. */
  ack(chat: string): { reported: number; reported_at: string } {
    const file = this.load()
    const rec = record(file, chat)
    rec.reported = rec.messages.length
    rec.reported_at = this.now().toISOString()
    this.save(file)
    return { reported: rec.reported, reported_at: rec.reported_at }
  }

  /** One chat's ledger (the last `limit` messages). Reads no screen. */
  ledger(chat: string, limit = 100): ChatLedger {
    const rec = this.load().chats[chatKey(chat)]
    if (!rec) return { chat, kind: null, row: null, messages: [], reported: 0, reported_at: null }
    const skipped = Math.max(0, rec.messages.length - limit)
    return {
      chat,
      kind: rec.kind ?? null,
      row: rec.row ?? null,
      messages: rec.messages.slice(skipped),
      reported: Math.max(0, rec.reported - skipped),
      reported_at: rec.reported_at ?? null,
    }
  }

  private load(): InboxFile {
    const parsed = existsSync(this.path)
      ? (JSON.parse(readFileSync(this.path, 'utf8')) as Partial<InboxFile> | null)
      : null
    return { version: 1, chats: Object.assign(Object.create(null) as InboxFile['chats'], parsed?.chats) }
  }

  private save(file: InboxFile): void {
    mkdirSync(dirname(this.path), { recursive: true })
    const tmp = `${this.path}.tmp`
    writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 })
    renameSync(tmp, this.path)
  }
}

function append(rec: ChatRecord, messages: LedgerMessage[]): void {
  rec.messages.push(...messages)
  const dropped = rec.messages.splice(0, Math.max(0, rec.messages.length - KEEP)).length
  rec.reported = Math.max(0, rec.reported - dropped)
}

function record(file: InboxFile, chat: string): ChatRecord {
  const k = chatKey(chat)
  file.chats[k] ??= { messages: [], reported: 0 }
  return file.chats[k]
}
