import { afterAll, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatTarget } from '../client'
import { InboxStore } from '../inbox'
import { KakaoDesktopError } from '../types'
import { createReadApi as createApi, sendEnabled, serveCommand, type ReadApiOptions } from './serve'

// Every API in these tests gets its own ledger file under one temp root, never the real config dir.
const root = mkdtempSync(join(tmpdir(), 'kk-serve-'))
afterAll(() => rmSync(root, { recursive: true, force: true }))
let inboxes = 0
const tempInbox = () => new InboxStore(join(root, `inbox-${inboxes++}.json`))
const createReadApi = (opts: ReadApiOptions) => createApi({ inbox: tempInbox(), ...opts })

const TOKEN = 'x'.repeat(40)
const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0, steps: 1, actions: 1 }

function fakeClient(log: string[], delay = 0) {
  return () => ({
    usage,
    async listChats(limit: number, query?: string) {
      log.push(query === undefined ? `list:${limit}:start` : `search:${query}:${limit}`)
      await Bun.sleep(delay)
      if (query === undefined) log.push(`list:${limit}:end`)
      return [{ name: 'a', last_message: null, time: null, unread: 1, kind: 'personal' as const }]
    },
    async unreadChats(limit: number) {
      log.push(`unread:${limit}`)
      return []
    },
    async sendMessage(target: ChatTarget, text: string) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`send:${chat}:${text}`)
      if (chat === 'busy') throw new KakaoDesktopError('wait 20s', 'rate_limited')
      if (chat === 'unseen') return { chat, text, sent: false, observed: null, unconfirmed: 'look at the chat' }
      return { chat, text, sent: true, observed: text }
    },
    async readChat(target: ChatTarget, limit: number) {
      const chat = typeof target === 'string' ? target : '(self)'
      log.push(`read:${chat}:${limit}`)
      if (chat === 'boom') throw new KakaoDesktopError('could not open', 'task_failed')
      return [
        { sender: 'me', text: 'hi', time: null },
        { sender: chat, text: 'reply', time: 'PM 3:50' },
      ]
    },
  })
}

const post = (path: string, body: unknown, token = TOKEN) =>
  new Request(`http://x${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

describe('createReadApi', () => {
  it('serves health without auth and rejects a wrong token', async () => {
    const api = createReadApi({ token: TOKEN, createClient: fakeClient([]) })
    expect((await api(new Request('http://x/health'))).status).toBe(200)
    expect((await api(post('/chats', {}, 'y'.repeat(40)))).status).toBe(401)
    expect((await api(post('/chats', {}, ''))).status).toBe(401)
  })

  it('refuses to send unless sending is enabled', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    const res = await api(post('/send', { chat: 'a', text: 'b' }))
    expect(res.status).toBe(403)
    expect((await res.json()).code).toBe('send_disabled')
    expect((await api(post('/messages/send', { chat: 'a', text: 'b' }))).status).toBe(404)
    expect(log).toEqual([])
  })

  it('sends one message when enabled, validates text, maps rate limits to 429', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true, maxTextLength: 10 })
    expect((await api(post('/send', { chat: 'a', text: 'b' }, 'y'.repeat(40)))).status).toBe(401)
    const ok = await (await api(post('/send', { chat: ' 꽃집 ', text: '안녕하세요' }))).json()
    expect(ok.data).toEqual({ chat: '꽃집', text: '안녕하세요', sent: true, observed: '안녕하세요' })
    expect((await api(post('/send', { chat: 'a', text: '  ' }))).status).toBe(400)
    expect((await api(post('/send', { chat: 'a', text: 'x'.repeat(11) }))).status).toBe(400)
    expect((await api(post('/send', { text: 'hi' }))).status).toBe(400)
    expect((await api(post('/send', { chat: 'busy', text: 'hi' }))).status).toBe(429)
    const unseen = await api(post('/send', { chat: 'unseen', text: 'hi' }))
    expect(unseen.status).toBe(409)
    expect((await unseen.json()).data).toMatchObject({ sent: false, unconfirmed: 'look at the chat' })
    expect(log).toEqual(['send:꽃집:안녕하세요', 'send:busy:hi', 'send:unseen:hi'])
  })

  it('keeps a sent message a success when the ledger cannot record it', async () => {
    const inbox = tempInbox()
    spyOn(inbox, 'recordSent').mockImplementation(() => {
      throw new Error('disk full')
    })
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      const api = createReadApi({ token: TOKEN, createClient: fakeClient([]), allowSend: true, inbox })
      const res = await api(post('/send', { chat: 'a', text: 'b' }))
      expect(res.status).toBe(200)
      expect((await res.json()).data.sent).toBe(true)
      expect(String(stderr.mock.calls[0]?.[0])).toContain('disk full')
    } finally {
      mock.restore()
    }
  })

  it('reads the allow-send switch from the flag or the environment', () => {
    expect(sendEnabled(undefined, {})).toBe(false)
    expect(sendEnabled(true, {})).toBe(true)
    expect(sendEnabled(undefined, { KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND: 'true' })).toBe(true)
    expect(sendEnabled(undefined, { KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND: '0' })).toBe(false)
  })

  it('lists chats, unread chats, and reads a chat with usage', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), maxLimit: 30 })
    const chats = await (await api(post('/chats', { limit: 99 }))).json()
    expect(chats.data[0].name).toBe('a')
    expect(chats.usage.steps).toBe(1)
    await api(post('/chats', { unread: true }))
    const msgs = await (await api(post('/messages', { chat: ' 꽃집 ', limit: 5 }))).json()
    expect(msgs.data[0].text).toBe('hi')
    expect(log).toEqual(['list:30:start', 'list:30:end', 'unread:20', 'read:꽃집:5'])
  })

  it('keeps a ledger: changed rows, new and unreported messages, sends, ack', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const first = await (await api(post('/chats', { query: '민지' }))).json()
    expect(first.data[0]).toMatchObject({ name: 'a', kind: 'personal', changed: true })
    expect((await (await api(post('/chats', { query: '민지' }))).json()).data[0].changed).toBe(false)
    expect((await api(post('/chats', { query: 'x\ny' }))).status).toBe(400)

    await api(post('/send', { chat: '민지', text: 'hi' }))
    const read = await (await api(post('/messages', { chat: '민지' }))).json()
    expect(read.data).toHaveLength(2)
    expect(read.new.map((m: { text: string }) => m.text)).toEqual(['reply'])
    expect(read.unreported.map((m: { text: string }) => m.text)).toEqual(['reply'])
    expect(read.gap).toBe(false)

    const ledger = await (await api(post('/ledger', { chat: '민지' }))).json()
    expect(ledger.data.messages.map((m: { text: string }) => m.text)).toEqual(['hi', 'reply'])
    expect(ledger.data.reported).toBe(1)
    expect((await (await api(post('/ack', { chat: '민지' }))).json()).data.reported).toBe(2)
    // The ledger and ack never touch the display.
    expect(log).toEqual(['search:민지:20', 'search:민지:20', 'send:민지:hi', 'read:민지:20'])
  })

  it('caps the default ledger limit at maxLimit', async () => {
    const api = createReadApi({ token: TOKEN, createClient: fakeClient([]), maxLimit: 1 })
    await api(post('/messages', { chat: 'a' }))
    const ledger = await (await api(post('/ledger', { chat: 'a' }))).json()
    expect(ledger.data.messages.map((m: { text: string }) => m.text)).toEqual(['reply'])
  })

  it('validates input and maps task failures to 502', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log) })
    expect((await api(post('/messages', {}))).status).toBe(400)
    expect((await api(post('/chats', { limit: -1 }))).status).toBe(400)
    expect((await api(post('/chats', { query: 'a', unread: true }))).status).toBe(400)
    for (const body of ['{"unread": tru', '[1]', '"x"']) {
      const res = await api(
        new Request('http://x/chats', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body }),
      )
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('invalid_option')
    }
    expect(log).toEqual([])
    const res = await api(post('/messages', { chat: 'boom' }))
    expect(res.status).toBe(502)
    expect((await res.json()).code).toBe('task_failed')
  })

  it('selects the self chat only with self: true, and takes chat literally', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log), allowSend: true })
    const read = await (await api(post('/messages', { self: true }))).json()
    expect(read.data).toHaveLength(2)
    expect(read.new).toBeUndefined()
    await api(post('/send', { self: true, text: 'hi' }))
    await api(post('/messages', { chat: 'me' }))
    expect((await api(post('/send', { chat: 'me', self: true, text: 'hi' }))).status).toBe(400)
    expect((await api(post('/ack', { self: true }))).status).toBe(400)
    expect(log).toEqual(['read:(self):20', 'send:(self):hi', 'read:me:20'])
  })

  it('runs requests one at a time', async () => {
    const log: string[] = []
    const api = createReadApi({ token: TOKEN, createClient: fakeClient(log, 30) })
    await Promise.all([api(post('/chats', { limit: 1 })), api(post('/chats', { limit: 2 }))])
    expect(log).toEqual(['list:1:start', 'list:1:end', 'list:2:start', 'list:2:end'])
  })
})

describe('serve', () => {
  it('rejects an invalid --max-steps before serving', async () => {
    const saved = process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN
    process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN = TOKEN
    const serve = spyOn(Bun, 'serve').mockImplementation((() => undefined) as never)
    const exit = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      await serveCommand.parseAsync(['node', 'serve', '--max-steps', '0'])
      expect(serve).not.toHaveBeenCalled()
      expect(exit).toHaveBeenCalledWith(1)
    } finally {
      mock.restore()
      if (saved === undefined) delete process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN
      else process.env.KAKAOTALK_DESKTOP_SERVE_TOKEN = saved
    }
  })
})
