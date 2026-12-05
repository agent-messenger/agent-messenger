import { timingSafeEqual } from 'node:crypto'

import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'

import { SELF_CHAT, type KakaoTalkDesktopClient } from '../client'
import { InboxStore } from '../inbox'
import { KakaoDesktopError } from '../types'
import { createClient, parsePositiveInt, type CommonOptions } from './shared'

type ClientFactory = () => Pick<
  KakaoTalkDesktopClient,
  'listChats' | 'unreadChats' | 'readChat' | 'sendMessage' | 'usage'
>

export interface ReadApiOptions {
  token: string
  createClient: ClientFactory
  maxLimit?: number
  /** Enables POST /send. Off by default. The client's send caps and ledger still apply. */
  allowSend?: boolean
  /** Longest message accepted by POST /send. */
  maxTextLength?: number
  /** Ledger of chat rows and messages read (default: the config dir's inbox.json). */
  inbox?: InboxStore
}

const ENDPOINTS = [
  'GET /health',
  'POST /chats',
  'POST /messages',
  'POST /ledger',
  'POST /ack',
  'POST /send (when enabled)',
]
const PATHS = ['/chats', '/messages', '/ledger', '/ack', '/send']

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })

function authorized(header: string | null, token: string): boolean {
  const given = Buffer.from(header?.startsWith('Bearer ') ? header.slice(7).trim() : '')
  const want = Buffer.from(token)
  return given.length === want.length && timingSafeEqual(given, want)
}

/**
 * HTTP API over the desktop app, for another agent (e.g. a planner bot in the same cluster).
 * Reading is always on; sending only with `allowSend`, and then under the same per-hour,
 * per-day and gap caps (shared ledger) as the CLI. The display is a single shared resource,
 * so requests that use it run one at a time, in order, and each task also holds the client's
 * desktop lock file, which CLI commands using the same config dir take too.
 *
 * Statuses: 400 for a bad body or option, 401 without the token, 409 when `/send` pressed
 * Enter but saw no new bubble (`data.sent` is false; the message may be posted, so look at the
 * chat before retrying), 429 at a send cap, 502 when a task fails.
 *
 * Every read also goes into the inbox ledger (see InboxStore): chat rows get `changed` (new
 * activity since the previous look), messages get `seen_at`, and a per-chat cursor tracks
 * what was already reported to the owner, so the caller can say what is new since then.
 *
 *   GET  /health                            no auth
 *   POST /chats    {limit?, unread? | query?} chat rows with kind and changed (nothing is marked read)
 *   POST /messages {chat|self, limit?}       last messages, plus new/unreported/gap (marks the chat read)
 *   POST /ledger   {chat, limit?}            stored messages and cursor of one chat (no screen)
 *   POST /ack      {chat}                    everything stored for the chat counts as reported
 *   POST /send     {chat|self, text}         one message (only with allowSend); self: true = 나와의 채팅
 */
export function createReadApi(opts: ReadApiOptions): (req: Request) => Promise<Response> {
  const maxLimit = opts.maxLimit ?? 50
  const maxTextLength = opts.maxTextLength ?? 1000
  const inbox = opts.inbox ?? new InboxStore()
  let queue: Promise<unknown> = Promise.resolve()
  let pending = 0
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    pending++
    const next = queue.then(fn, fn).finally(() => pending--)
    queue = next.catch(() => undefined)
    return next
  }
  const limitOf = (raw: unknown, fallback: number) => {
    if (raw === undefined) return Math.min(fallback, maxLimit)
    if (!Number.isInteger(raw) || (raw as number) <= 0) {
      throw new KakaoDesktopError('limit must be a positive integer.', 'invalid_option')
    }
    return Math.min(raw as number, maxLimit)
  }

  return async (req) => {
    const path = new URL(req.url).pathname
    if (req.method === 'GET' && path === '/health') {
      return json(200, { ok: true, busy: pending > 0, pending, send: opts.allowSend === true })
    }
    if (!authorized(req.headers.get('authorization'), opts.token)) return json(401, { error: 'unauthorized' })
    if (req.method !== 'POST' || !PATHS.includes(path)) {
      return json(404, { error: 'not found', endpoints: ENDPOINTS })
    }
    if (path === '/send' && opts.allowSend !== true) {
      return json(403, { error: 'sending is disabled on this server', code: 'send_disabled' })
    }

    try {
      const body = parseBody(await req.text())
      if (path === '/chats') {
        const limit = limitOf(body.limit, 20)
        const query = typeof body.query === 'string' ? body.query.trim() : undefined
        if (query !== undefined && (query === '' || query.length > 50 || /[\r\n]/.test(query))) {
          throw new KakaoDesktopError('query must be 1-50 characters on one line.', 'invalid_option')
        }
        if (query !== undefined && body.unread === true) {
          throw new KakaoDesktopError('query and unread cannot be combined.', 'invalid_option')
        }
        return json(
          200,
          await serial(async () => {
            const client = opts.createClient()
            const rows =
              query !== undefined
                ? await client.listChats(limit, query)
                : body.unread === true
                  ? await client.unreadChats(limit)
                  : await client.listChats(limit)
            return { data: inbox.updateRows(rows), usage: client.usage }
          }),
        )
      }
      const chat = typeof body.chat === 'string' ? body.chat.trim() : ''
      // `self: true` (POST /messages and /send) is your own chat; `chat` is always a chat name.
      const self = body.self === true && (path === '/messages' || path === '/send')
      if (!chat === !self) throw new KakaoDesktopError('Give either chat (string) or self: true.', 'invalid_option')
      if (path === '/ledger') return json(200, { data: inbox.ledger(chat, limitOf(body.limit, 100)) })
      if (path === '/ack') return json(200, { data: inbox.ack(chat) })
      if (path === '/send') {
        const text = typeof body.text === 'string' ? body.text : ''
        if (!text.trim()) throw new KakaoDesktopError('text (string) is required.', 'invalid_option')
        if (text.length > maxTextLength) {
          throw new KakaoDesktopError(`text is longer than ${maxTextLength} characters.`, 'invalid_option')
        }
        const result = await serial(async () => {
          const client = opts.createClient()
          const data = await client.sendMessage(self ? SELF_CHAT : chat, text)
          // The message is out: a ledger failure must not read as a failed send, which a caller would retry.
          if (data.sent && !self) {
            try {
              inbox.recordSent(chat, text)
            } catch (error) {
              process.stderr.write(`agent-kakaotalk-desktop: inbox not updated: ${(error as Error).message}\n`)
            }
          }
          return { data, usage: client.usage }
        })
        // Not 5xx: HTTP clients retry those on their own, and this message may already be posted.
        return json(result.data.sent ? 200 : 409, result)
      }
      const limit = limitOf(body.limit, 20)
      return json(
        200,
        await serial(async () => {
          const client = opts.createClient()
          const data = await client.readChat(self ? SELF_CHAT : chat, limit)
          // The self chat holds only this account's messages, so it has no ledger.
          return self
            ? { data, usage: client.usage }
            : { data, ...inbox.mergeMessages(chat, data), usage: client.usage }
        }),
      )
    } catch (error) {
      if (error instanceof KakaoDesktopError) {
        const status = error.code === 'invalid_option' ? 400 : error.code === 'rate_limited' ? 429 : 502
        return json(status, error.toJSON())
      }
      return json(500, { error: (error as Error).message })
    }
  }
}

/** An empty body is `{}`; anything else must be a JSON object. */
function parseBody(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new KakaoDesktopError('The request body is not valid JSON.', 'invalid_option')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new KakaoDesktopError('The request body must be a JSON object.', 'invalid_option')
  }
  return parsed as Record<string, unknown>
}

export function sendEnabled(flag: boolean | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    flag === true || ['1', 'true', 'yes'].includes(env.KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND?.trim().toLowerCase() ?? '')
  )
}

async function serveAction(
  options: CommonOptions & { port?: string; host?: string; allowSend?: boolean },
): Promise<void> {
  try {
    const token = process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN?.trim()
    if (!token || token.length < 32) {
      throw new KakaoDesktopError(
        'Set KAKAOTALK_DESKTOP_SERVE_TOKEN (at least 32 characters) before serving.',
        'invalid_option',
      )
    }
    const port = parsePositiveInt(options.port, 8787, '--port')
    // Checked here so a bad value fails at startup, not on every request.
    parsePositiveInt(options.maxSteps, 20, '--max-steps')
    const allowSend = sendEnabled(options.allowSend)
    const handler = createReadApi({ token, allowSend, createClient: () => createClient(options) })
    Bun.serve({ port, hostname: options.host ?? '0.0.0.0', idleTimeout: 0, fetch: handler })
    process.stderr.write(
      `agent-kakaotalk-desktop: API on ${options.host ?? '0.0.0.0'}:${port} (send ${allowSend ? 'on' : 'off'})\n`,
    )
  } catch (error) {
    handleError(error as Error)
  }
}

export const serveCommand = new Command('serve')
  .description(
    'Serve an HTTP API (chat list, read chat; send with --allow-send) for another agent; needs KAKAOTALK_DESKTOP_SERVE_TOKEN',
  )
  .option('--port <port>', 'port', '8787')
  .option('--host <host>', 'bind address', '0.0.0.0')
  .option('--allow-send', 'enable POST /send (or KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND=true); send caps still apply')
  .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
  .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
  .option('--max-steps <n>', 'max model steps per task', '20')
  .option('--verbose', 'log actions and token usage to stderr')
  .action(serveAction)
