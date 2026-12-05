import { describe, expect, it } from 'bun:test'

import { solidPng } from './test-helpers'
import type { KakaoDesktopChat, KakaoDesktopMessage } from './types'
import { DEFAULT_WATCH, KakaoDesktopWatcher } from './watcher'

const white = solidPng(320, 200, [255, 255, 255])
const black = solidPng(320, 200, [0, 0, 0])

function fakeClient(unread: KakaoDesktopChat[], messages: KakaoDesktopMessage[]) {
  const calls = { unread: 0, read: [] as string[] }
  return {
    calls,
    client: {
      unreadChats: async () => {
        calls.unread++
        return unread
      },
      readChat: async (name: string) => {
        calls.read.push(name)
        return messages
      },
    },
  }
}

describe('KakaoDesktopWatcher', () => {
  const chat = { name: '드레스샵', last_message: '견적', time: null, unread: 1 }
  const msgs = [
    { sender: 'me', text: '문의드려요', time: null },
    { sender: '드레스샵', text: '견적 보내드렸어요', time: '오후 3:10' },
  ]

  it('calls the model on the first tick and when the screen changes, not otherwise', async () => {
    const { client, calls } = fakeClient([chat], msgs)
    // A changed tick takes two screenshots (before and after reading); an unchanged one takes one.
    const screens = [white, white, white, black, black]
    const desktop = { screenshot: async () => screens.shift() ?? black }
    const w = new KakaoDesktopWatcher(client, desktop, { ...DEFAULT_WATCH, heartbeatTicks: 0 })
    const first = await w.tick()
    expect(first).toEqual([
      { type: 'unread', chat },
      { type: 'message', chat: '드레스샵', message: msgs[1]! },
    ])
    expect(await w.tick()).toEqual([])
    expect(calls.unread).toBe(1)
    // Screen changed: asks again, but the same message is not emitted twice.
    expect(await w.tick()).toEqual([{ type: 'unread', chat }])
    expect(calls.unread).toBe(2)
  })

  it('peek mode reports unread rows without opening chats', async () => {
    const { client, calls } = fakeClient([chat], msgs)
    const w = new KakaoDesktopWatcher(client, { screenshot: async () => white }, { ...DEFAULT_WATCH, openChats: false })
    expect(await w.tick()).toEqual([{ type: 'unread', chat }])
    expect(calls.read).toEqual([])
  })

  it('filters by chat name and turns failures into error events', async () => {
    const { client } = fakeClient([chat, { ...chat, name: '광고' }], msgs)
    const w = new KakaoDesktopWatcher(
      client,
      { screenshot: async () => white },
      { ...DEFAULT_WATCH, chats: ['광고'], openChats: false },
    )
    expect((await w.tick()).map((e) => (e.type === 'unread' ? e.chat.name : e.type))).toEqual(['광고'])

    const broken = new KakaoDesktopWatcher(
      {
        unreadChats: async () => Promise.reject(Object.assign(new Error('not logged in'), { code: 'task_failed' })),
        readChat: async () => [],
      },
      { screenshot: async () => white },
    )
    expect(await broken.tick()).toEqual([{ type: 'error', error: 'not logged in', code: 'task_failed' }])
  })

  it('emits a repeated identical message, but not a re-read one', async () => {
    const x = { sender: '드레스샵', text: '네', time: '오후 3:10' }
    const reads = [
      [msgs[0]!, x],
      [msgs[0]!, x, x],
      [msgs[0]!, x, x],
    ]
    const w = new KakaoDesktopWatcher(
      { unreadChats: async () => [chat], readChat: async () => reads.shift() ?? [] },
      { screenshot: async () => white },
      { ...DEFAULT_WATCH, heartbeatTicks: 1 },
    )
    const messages = async () => (await w.tick()).filter((e) => e.type === 'message')
    expect(await messages()).toHaveLength(1)
    // Same sender, text and minute: a second message.
    expect(await messages()).toEqual([{ type: 'message', chat: '드레스샵', message: x }])
    // The same window read again (a stale badge): nothing new.
    expect(await messages()).toEqual([])
  })

  it('reads the remaining chats when one of them fails', async () => {
    const other = { ...chat, name: '빛새김' }
    const w = new KakaoDesktopWatcher(
      {
        unreadChats: async () => [chat, other],
        readChat: async (name: string) => {
          if (name === '드레스샵') throw Object.assign(new Error('chat not found'), { code: 'task_failed' })
          return msgs
        },
      },
      { screenshot: async () => white },
    )
    expect(await w.tick()).toEqual([
      { type: 'unread', chat },
      { type: 'error', error: 'chat not found', code: 'task_failed', chat: '드레스샵' },
      { type: 'unread', chat: other },
      { type: 'message', chat: '빛새김', message: msgs[1]! },
    ])
  })

  it('turns screenshot failures into error events and keeps the events it has', async () => {
    const { client } = fakeClient([chat], msgs)
    const fail = () => Promise.reject(Object.assign(new Error('no display'), { code: 'screenshot_failed' }))
    const first = new KakaoDesktopWatcher(client, { screenshot: fail })
    expect(await first.tick()).toEqual([{ type: 'error', error: 'no display', code: 'screenshot_failed' }])

    const screens = [async () => white, fail]
    const trailing = new KakaoDesktopWatcher(client, { screenshot: () => (screens.shift() ?? fail)() })
    expect(await trailing.tick()).toEqual([
      { type: 'unread', chat },
      { type: 'message', chat: '드레스샵', message: msgs[1]! },
      { type: 'error', error: 'no display', code: 'screenshot_failed' },
    ])
  })

  it('reports an overflow when the badge exceeds the per-chat cap', async () => {
    const { client, calls } = fakeClient([{ ...chat, unread: 11 }], [])
    const w = new KakaoDesktopWatcher(client, { screenshot: async () => white })
    expect(await w.tick()).toContainEqual({ type: 'overflow', chat: '드레스샵', unread: 11, read: 10 })
    expect(calls.read).toEqual(['드레스샵'])
  })

  it('stops without waiting out the interval', async () => {
    const { client } = fakeClient([], [])
    let sleeping = () => {}
    const asleep = new Promise<void>((resolve) => {
      sleeping = resolve
    })
    const w = new KakaoDesktopWatcher(client, { screenshot: async () => white }, DEFAULT_WATCH, () => {
      sleeping()
      return new Promise<void>(() => {}) // an interval that never ends on its own
    })
    const done = w.run(() => {})
    await asleep
    w.stop()
    await done
    expect(w.stopping).toBe(true)
  })

  it('fires the heartbeat without a change', async () => {
    const { client, calls } = fakeClient([], [])
    const w = new KakaoDesktopWatcher(
      client,
      { screenshot: async () => white },
      { ...DEFAULT_WATCH, heartbeatTicks: 2 },
    )
    await w.tick()
    await w.tick()
    expect(calls.unread).toBe(2)
  })
})
