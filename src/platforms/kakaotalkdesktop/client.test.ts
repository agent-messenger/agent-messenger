import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { KakaoTalkDesktopClient, sameChat, SELF_CHAT } from './client'
import { ComputerAgent } from './computer-agent'
import type { DesktopWindow } from './controller'
import { FileLock } from './lock'
import { ActionPacer, SendLimiter, type Sleep } from './pacing'
import { FakeDesktop, MAIN_WINDOW, noSleep, reply, ScriptedClient, toolUse } from './test-helpers'

const finish = (result: unknown) => reply([toolUse('finish', { success: true, note: '', result }, null)])

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})
function tempPath(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kd-'))
  dirs.push(dir)
  return join(dir, name)
}

const roomy = { maxSendsPerHour: 10, maxSendsPerDay: 10, minSendGapMs: 0 }
const CHAT = '드레스샵'
/** The self chat's window title is the user's profile name. */
const PROFILE = '홍길동'

/** A chat window covering the whole 1920x1080 screen, in front of the main window. */
const chatWindow = (name: string, id = '2'): DesktopWindow => ({ id, name, x: 0, y: 0, width: 1920, height: 1080 })

/** `lockSleep` makes the display lock wait for its holder (it runs while waiting) instead of failing at once. */
function setup(
  replies: ReturnType<typeof finish>[],
  caps = roomy,
  extra: { now?: () => number; lockSleep?: Sleep } = {},
) {
  const desktop = new FakeDesktop()
  desktop.windows = [chatWindow(CHAT), MAIN_WINDOW]
  desktop.active = [chatWindow(CHAT)]
  const api = new ScriptedClient(replies)
  const agent = new ComputerAgent(api, desktop, {
    pacer: new ActionPacer({ minActionGapMs: 0, jitterMs: 0 }, noSleep),
    sleep: noSleep,
  })
  const limiter = new SendLimiter({ caps, path: tempPath('l.json'), now: extra.now })
  const lock = new FileLock(tempPath('desktop.lock'), {
    waitMs: extra.lockSleep ? 60_000 : 0,
    pollMs: 1,
    sleep: extra.lockSleep ?? noSleep,
  })
  return {
    desktop,
    api,
    limiter,
    client: new KakaoTalkDesktopClient(agent, desktop, { limiter, lock, sleep: noSleep }),
  }
}

const A = { sender: '꽃집', text: '견적 보내드렸어요', time: '오후 3:10' }
const mine = (text: string) => ({ sender: 'me', text, time: null })
const theirs = (text: string) => ({ sender: '상대', text, time: '오후 3:10' })
const openedAs = (title: string, selfChat: boolean, recent: unknown[] = [A]) =>
  finish({ chat_title: title, is_self_chat: selfChat, input_box: [640, 700], input_empty: true, recent })
const opened = openedAs(CHAT, false)
const profileRead = (name = PROFILE, friends = 0, chats = 0) =>
  finish({ profile_name: name, same_name_friends: friends, same_name_chats: chats })
const after = (...recent: unknown[]) => finish({ recent, input_empty: true })
/** What the model reads in the message box after the paste. */
const drafted = (draft: string) => finish({ draft })
const keyboardTouched = (desktop: FakeDesktop) => desktop.calls.some((c) => c.op === 'typeText' || c.op === 'key')
const keys = (desktop: FakeDesktop) => desktop.calls.filter((c) => c.op === 'key').map((c) => c.args[0])

describe('sameChat', () => {
  it('needs the exact name, apart from Unicode form and runs of spaces', () => {
    expect(sameChat(' 웨딩  단톡 ', '웨딩 단톡')).toBe(true)
    expect(sameChat('꽃집 사진', '꽃집 사진'.normalize('NFD'))).toBe(true)
    expect(sameChat('Design', 'Design Archive')).toBe(false)
    expect(sameChat('꽃집 사진', '꽃집사진')).toBe(false)
    expect(sameChat('웨딩 단톡', '웨딩 단톡 (4)')).toBe(false)
    expect(sameChat('', '')).toBe(false)
    expect(sameChat('  ', '꽃집')).toBe(false)
  })
})

describe('KakaoTalkDesktopClient', () => {
  it('lists chats and filters unread', async () => {
    const chats = [
      { name: CHAT, last_message: '견적 보내드렸어요', time: '오후 3:10', unread: 2 },
      { name: '홍길동', last_message: null, time: null, unread: 0, kind: 'self' as const },
    ]
    const { client } = setup([finish({ chats })])
    expect(await client.unreadChats()).toEqual([chats[0]!])
  })

  it('keeps a chat name as the model reports it, even digits equal to the member count', async () => {
    const row = (name: string, members: number | null) => ({
      name,
      members,
      last_message: null,
      time: null,
      unread: 1,
      kind: 'group' as const,
    })
    const { client } = setup([
      finish({
        chats: [row('Release 7', 7), row('등산 동호회', 169), row('독서 모임 1번방', null), row('7', 7)],
      }),
    ])
    expect((await client.listChats()).map((c) => [c.name, 'members' in c])).toEqual([
      ['Release 7', false],
      ['등산 동호회', false],
      ['독서 모임 1번방', false],
      ['7', false],
    ])
  })

  it('refuses an empty search before any model call', async () => {
    const { client, api } = setup([])
    for (const query of ['', '  ']) {
      await expect(client.listChats(20, query)).rejects.toMatchObject({ code: 'invalid_option' })
    }
    expect(api.requests).toHaveLength(0)
  })

  it('finds unread chats beyond the result limit', async () => {
    const row = (name: string, unread: number) => ({ name, last_message: null, time: null, unread })
    const { client } = setup([finish({ chats: [row('a', 0), row('b', 0), row('c', 3), row('d', 1)] })])
    expect(await client.unreadChats(1)).toEqual([row('c', 3)])
  })

  it('reads a chat and checks the window title', async () => {
    const { client } = setup([
      finish({ chat_title: CHAT, is_self_chat: false, messages: [{ sender: CHAT, text: '안녕하세요', time: null }] }),
    ])
    expect(await client.readChat(CHAT)).toHaveLength(1)
    const wrong = setup([finish({ chat_title: '꽃집', is_self_chat: false, messages: [] })])
    await expect(wrong.client.readChat(CHAT)).rejects.toMatchObject({ code: 'task_failed' })
  })

  it('reads 나와의 채팅 only when the model verified the self chat', async () => {
    const self = setup([finish({ chat_title: PROFILE, is_self_chat: true, messages: [] })])
    expect(await self.client.readChat(SELF_CHAT)).toEqual([])
    const other = setup([finish({ chat_title: PROFILE, is_self_chat: false, messages: [] })])
    await expect(other.client.readChat(SELF_CHAT)).rejects.toMatchObject({ code: 'task_failed' })
  })

  it('sends by clicking the box, pasting and pressing Enter exactly once', async () => {
    const { client, desktop, api } = setup([opened, drafted('테스트 메시지'), after(A, mine('테스트 메시지'))])
    const res = await client.sendMessage(CHAT, '테스트 메시지')
    expect(res).toEqual({ chat: CHAT, text: '테스트 메시지', sent: true, observed: '테스트 메시지' })
    const ops = desktop.calls.filter((c) => c.op !== 'screenshot')
    expect(ops).toEqual([
      { op: 'click', args: [960, 1050, 'left', 1, undefined] },
      { op: 'typeText', args: ['테스트 메시지'] },
      { op: 'click', args: [960, 1050, 'left', 1, undefined] },
      { op: 'key', args: ['Return', undefined] },
      { op: 'key', args: ['Escape', undefined] },
    ])
    expect(api.requests).toHaveLength(3)
  })

  it('counts the tokens of a task that failed', async () => {
    const { client } = setup([
      reply([toolUse('screenshot', {})]),
      reply([toolUse('finish', { success: false, note: 'chat not found', result: {} }, null)]),
    ])
    await expect(client.readChat(CHAT)).rejects.toMatchObject({ code: 'task_failed' })
    expect(client.usage).toMatchObject({ input_tokens: 200, output_tokens: 20, steps: 2, actions: 1 })
  })

  it('checks the real focused window, not the title the model reports', async () => {
    const { client, desktop } = setup([opened])
    desktop.active = [chatWindow('가족 단톡')]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'click') || keyboardTouched(desktop)).toBe(false)
  })

  it('refuses a chat whose name only starts with the requested one', async () => {
    const { client, desktop } = setup([openedAs('Design', false)])
    desktop.active = [chatWindow('Design Archive')]
    await expect(client.sendMessage('Design', 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('never treats a same-named friend as a named chat when the model says it is the self chat', async () => {
    const { client, desktop } = setup([openedAs(CHAT, true)])
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('sends to 나와의 채팅 in the focused window the model verified as the self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, true), drafted('x'), after(A, mine('x'))])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    expect(await client.sendMessage(SELF_CHAT, 'x')).toMatchObject({ chat: PROFILE, sent: true })
    expect(keys(desktop)).toEqual(['Return', 'Escape'])
  })

  it('refuses 나와의 채팅 when the model does not verify the self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, false)])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when the focused window is not the verified self chat', async () => {
    const { client, desktop } = setup([profileRead(), openedAs(PROFILE, true)])
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when the window title is not the profile name read in a separate step', async () => {
    // The open step agrees with itself (title and is_self_chat), but the profile read says otherwise.
    const { client, desktop } = setup([profileRead('김철수'), openedAs(PROFILE, true)])
    desktop.windows = [chatWindow(PROFILE), MAIN_WINDOW]
    desktop.active = [chatWindow(PROFILE)]
    await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('refuses 나와의 채팅 when a friend or chat has the same name as the profile', async () => {
    for (const read of [profileRead(PROFILE, 1, 0), profileRead(PROFILE, 0, 2), profileRead(' ')]) {
      const { client, desktop, api } = setup([read])
      await expect(client.sendMessage(SELF_CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
      // Refused before the chat is even opened.
      expect(api.requests).toHaveLength(1)
      expect(keyboardTouched(desktop)).toBe(false)
    }
  })

  it('refuses when the reported input box is covered by another window', async () => {
    const { client, desktop } = setup([opened])
    desktop.windows = [{ ...MAIN_WINDOW, id: '9', name: '알림' }, chatWindow(CHAT)]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'click') || keyboardTouched(desktop)).toBe(false)
  })

  it('does not press Enter when focus moves between paste and submit', async () => {
    const { client, desktop } = setup([opened], { ...roomy, maxSendsPerHour: 1 })
    // Recipient check, after the click, then before Enter: another window took focus.
    desktop.active = [chatWindow(CHAT), chatWindow(CHAT), chatWindow('가족 단톡', '3')]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({
      code: 'task_failed',
      message: expect.stringContaining('may still be in the message box'),
    })
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(true)
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
  })

  it('does not press Enter when the message box does not show the pasted text', async () => {
    // The paste went to another control of the right window, such as its search field.
    const { client, desktop } = setup([opened, drafted('')], { ...roomy, maxSendsPerHour: 1 })
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'typeText')).toBe(true)
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
  })

  it('does not press Enter when focus moves after the box was seen holding the text', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    // Recipient check, after the click, after the paste, then after the click right before Enter.
    desktop.active = [chatWindow(CHAT), chatWindow(CHAT), chatWindow(CHAT), chatWindow('가족 단톡', '3')]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
  })

  it('does not click the box again or press Enter when a window covers it after the paste', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    desktop.typeText = async () => {
      desktop.windows = [{ ...MAIN_WINDOW, id: '9', name: '알림' }, ...desktop.windows]
    }
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
  })

  it('does not press Enter when focus moves while the send is being recorded', async () => {
    const { client, desktop, limiter } = setup([opened, drafted('x')])
    const reserve = limiter.reserve.bind(limiter)
    limiter.reserve = async () => {
      await reserve()
      desktop.active = [chatWindow('가족 단톡', '3')]
    }
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keys(desktop)).toEqual([])
  })

  it('does not press Enter when the box shows other text than a message of only symbols', async () => {
    for (const [text, draft] of [
      [':)', 'hello'],
      ['🙂', ''],
      ['🙂', ':)'],
    ] as const) {
      const { client, desktop } = setup([opened, drafted(draft)])
      await expect(client.sendMessage(CHAT, text)).rejects.toMatchObject({ code: 'task_failed' })
      expect(keys(desktop)).toEqual([])
    }
  })

  it('confirms a message of only symbols only by a bubble with exactly those symbols', async () => {
    const unrelated = setup([opened, drafted(':)'), after(A, mine('hello'))])
    expect((await unrelated.client.sendMessage(CHAT, ':)')).sent).toBe(false)
    const other = setup([opened, drafted('🙂'), after(A, mine(':)'))])
    expect((await other.client.sendMessage(CHAT, '🙂')).sent).toBe(false)
    const same = setup([opened, drafted('🙂'), after(A, mine(' 🙂'))])
    expect((await same.client.sendMessage(CHAT, '🙂')).sent).toBe(true)
  })

  it('reports an unconfirmed send when focus leaves the chat before or during the check after Enter', async () => {
    // Focus is read for the recipient, after each click and the paste, then before and after the check.
    for (const [kept, reads] of [
      [4, 2],
      [5, 3],
    ] as const) {
      const { client, desktop, api } = setup([opened, drafted('x'), after(A, mine('x'))])
      desktop.active = [...Array<DesktopWindow>(kept).fill(chatWindow(CHAT)), chatWindow('가족 단톡', '3')]
      const res = await client.sendMessage(CHAT, 'x')
      expect(res).toMatchObject({ sent: false, observed: null })
      expect(res.unconfirmed).toContain('focus moved')
      expect(api.requests).toHaveLength(reads)
      // No Escape into the window that took focus.
      expect(keys(desktop)).toEqual(['Return'])
    }
  })

  it('does not press Enter when the pointer is off the box after the last click', async () => {
    const { client, desktop } = setup([opened, drafted('x')])
    desktop.cursorPosition = async () => [10, 10]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'key')).toBe(false)
  })

  it('does not paste when the chat window moved after the click', async () => {
    const { client, desktop } = setup([opened])
    desktop.active = [chatWindow(CHAT), { ...chatWindow(CHAT), x: 40 }]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(keyboardTouched(desktop)).toBe(false)
  })

  it('lets only the self-chat route click inside the profile card it opens', async () => {
    const card = { id: '5', name: PROFILE, x: 960, y: 0, width: 960, height: 1080 }
    const clickCard = reply([toolUse('left_click', { coordinate: [1000, 700] })])
    const read = (selfChat: boolean, title: string) =>
      finish({ chat_title: title, is_self_chat: selfChat, messages: [] })
    const self = setup([clickCard, read(true, PROFILE)])
    self.desktop.windows = [card, ...self.desktop.windows]
    self.desktop.visible = ['1']
    await self.client.readChat(SELF_CHAT)
    expect(self.desktop.calls.filter((c) => c.op === 'click')).toHaveLength(1)

    const named = setup([clickCard, read(false, CHAT)])
    named.desktop.windows = [card, ...named.desktop.windows]
    named.desktop.visible = ['1']
    await named.client.readChat(CHAT)
    expect(named.desktop.calls.filter((c) => c.op === 'click')).toHaveLength(0)
  })

  it('takes every chat name literally, even one that reads like the self chat', async () => {
    for (const name of ['me', 'self', 'mychat', '나와의 채팅']) {
      // A chat really named this is sent to as that chat, through the chat list, not the profile card.
      const named = setup([openedAs(name, false), drafted('x'), after(A, mine('x'))])
      named.desktop.windows = [chatWindow(name), MAIN_WINDOW]
      named.desktop.active = [chatWindow(name)]
      expect(await named.client.sendMessage(name, 'x')).toMatchObject({ chat: name, sent: true })
      const instruction = JSON.stringify(named.api.requests[0]!.messages[0])
      expect(instruction).toContain(`Open the chat named \\"${name}\\"`)
      // And the name never reaches the self chat, even when the model opens it.
      const self = setup([openedAs(name, true)])
      self.desktop.windows = [chatWindow(name), MAIN_WINDOW]
      self.desktop.active = [chatWindow(name)]
      await expect(self.client.sendMessage(name, 'x')).rejects.toMatchObject({ code: 'task_failed' })
      expect(keyboardTouched(self.desktop)).toBe(false)
    }
  })

  it('reports sent=false when the bubble does not match', async () => {
    const { client } = setup([opened, drafted('테스트'), after(A, mine('다른 메시지'))])
    const res = await client.sendMessage(CHAT, '테스트')
    expect(res.sent).toBe(false)
    expect(res.unconfirmed).toContain('may have been posted')
  })

  it('does not take an old identical bubble for the new one', async () => {
    const { client } = setup([openedAs(CHAT, false, [A, mine('네')]), drafted('네'), after(A, mine('네'))])
    expect((await client.sendMessage(CHAT, '네')).sent).toBe(false)
    // A full window: nothing shifted, so the last bubble is still the old one.
    const full = [A, mine('응'), mine('네')]
    const unchanged = setup([openedAs(CHAT, false, full), drafted('네'), after(...full)])
    expect((await unchanged.client.sendMessage(CHAT, '네')).sent).toBe(false)
  })

  it('does not confirm when every bubble read is an identical copy and the reading did not change', async () => {
    const same = (before: number, now: number) =>
      setup([
        openedAs(CHAT, false, Array(before).fill(mine('네'))),
        drafted('네'),
        after(...Array(now).fill(mine('네'))),
      ])
    for (const [before, now] of [
      [3, 3],
      [2, 2],
      [3, 2],
    ] as const) {
      const res = await same(before, now).client.sendMessage(CHAT, '네')
      expect(res.unconfirmed).toContain('may have been posted')
    }
    // One bubble more than before is still a new one.
    expect((await same(2, 3).client.sendMessage(CHAT, '네')).sent).toBe(true)
  })

  it('confirms a new bubble when the second reading differs a little or lists fewer bubbles', async () => {
    const before = [theirs('내일 회의 자료 공유드립니다'), theirs('3장부터 보시면 됩니다'), mine('네 확인할게요')]
    const reread = [
      theirs('3장부터 보시면 됩니다.'),
      mine('네 확인할게요 ⊠'),
      mine('오늘 저녁에 정리해서 다시 말씀드릴게요'),
    ]
    const { client } = setup([
      openedAs(CHAT, false, before),
      drafted('오늘 저녁에 정리해서 다시 말씀드릴게요'),
      after(...reread),
    ])
    expect((await client.sendMessage(CHAT, '오늘 저녁에 정리해서 다시 말씀드릴게요')).sent).toBe(true)
    const fewer = setup([
      openedAs(CHAT, false, before),
      drafted('좋아요'),
      after(mine('네 확인할게요'), mine('좋아요')),
    ])
    expect((await fewer.client.sendMessage(CHAT, '좋아요')).sent).toBe(true)
    // Only our bubble, though the chat had others: nothing lines it up with what was there.
    const alone = setup([openedAs(CHAT, false, before), drafted('좋아요'), after(mine('좋아요'))])
    expect((await alone.client.sendMessage(CHAT, '좋아요')).sent).toBe(false)
  })

  it('confirms a new bubble even when it repeats the previous one', async () => {
    const { client } = setup([openedAs(CHAT, false, [A, mine('네')]), drafted('네'), after(A, mine('네'), mine('네'))])
    expect((await client.sendMessage(CHAT, '네')).sent).toBe(true)
  })

  it('reports an unconfirmed send, and keeps the slot, when the check after Enter fails', async () => {
    const { client, desktop } = setup([opened, drafted('x')], { ...roomy, maxSendsPerHour: 1 })
    const res = await client.sendMessage(CHAT, 'x')
    expect(res).toMatchObject({ chat: CHAT, sent: false, observed: null })
    expect(res.unconfirmed).toContain('may have been posted')
    expect(desktop.calls.filter((c) => c.op === 'key')).toHaveLength(1)
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('reports an unconfirmed send when pressing Enter or the wait after it fails', async () => {
    const enter = setup([opened, drafted('x')], { ...roomy, maxSendsPerHour: 1 })
    enter.desktop.key = async () => {
      throw new Error('xdotool timed out')
    }
    const res = await enter.client.sendMessage(CHAT, 'x')
    expect(res).toMatchObject({ sent: false, observed: null })
    expect(res.unconfirmed).toContain('xdotool timed out')
    await expect(enter.client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })

    const wait = setup([opened, drafted('x')])
    const sleepy = new KakaoTalkDesktopClient(new ComputerAgent(wait.api, wait.desktop), wait.desktop, {
      limiter: new SendLimiter({ caps: roomy, path: tempPath('l.json') }),
      lock: new FileLock(tempPath('desktop.lock'), { waitMs: 0, pollMs: 1, sleep: noSleep }),
      sleep: async (ms) => {
        if (ms === 1500) throw new Error('interrupted')
      },
    })
    expect((await sleepy.sendMessage(CHAT, 'x')).unconfirmed).toContain('interrupted')
  })

  it('refuses to send when the message box already holds a draft', async () => {
    const { client, desktop } = setup([
      finish({ chat_title: CHAT, is_self_chat: false, input_box: [640, 700], input_empty: false, recent: [] }),
    ])
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect(desktop.calls.some((c) => c.op === 'click') || keyboardTouched(desktop)).toBe(false)
  })

  it('rate-limits before any model call', async () => {
    const { client, api } = setup([], { ...roomy, maxSendsPerHour: 0 })
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
    expect(api.requests).toHaveLength(0)
  })

  it('checks the caps again under the display lock, so a send that waited for it cannot exceed them', async () => {
    let letFirstGo = () => {}
    const firstHeld = new Promise<void>((resolve) => {
      letFirstGo = resolve
    })
    let first: Promise<unknown> = Promise.resolve()
    const { client, api, desktop } = setup(
      [opened, drafted('x'), after(A, mine('x')), opened],
      { ...roomy, maxSendsPerHour: 1 },
      {
        // The second send waits for the display while the first one finishes.
        lockSleep: async () => {
          letFirstGo()
          await first
        },
      },
    )
    const create = api.messages.create
    let calls = 0
    api.messages.create = async (params) => {
      if (calls++ === 0) await firstHeld
      return create(params)
    }
    first = client.sendMessage(CHAT, 'x')
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'rate_limited' })
    expect(await first).toMatchObject({ sent: true })
    expect(desktop.calls.filter((c) => c.op === 'typeText')).toHaveLength(1)
    expect(keys(desktop)).toEqual(['Return', 'Escape'])
  })

  it('measures the send gap from Enter, not from when the send started', async () => {
    let t = 1_000_000
    const { client, api } = setup(
      [opened, drafted('x'), after(A, mine('x'))],
      { ...roomy, minSendGapMs: 20_000 },
      { now: () => t },
    )
    const create = api.messages.create
    api.messages.create = async (params) => {
      t += 10_000 // each model call takes 10s
      return create(params)
    }
    expect((await client.sendMessage(CHAT, 'x')).sent).toBe(true)
    // 31s after the first send started, but only 11s after its Enter.
    t += 1_000
    await expect(client.sendMessage(CHAT, 'y')).rejects.toMatchObject({ code: 'rate_limited' })
  })

  it('does not count a send it refused before Enter', async () => {
    const { client, desktop } = setup([opened, opened, drafted('x'), after(A, mine('x'))], {
      ...roomy,
      maxSendsPerHour: 1,
    })
    desktop.active = [chatWindow('가족 단톡'), chatWindow(CHAT)]
    await expect(client.sendMessage(CHAT, 'x')).rejects.toMatchObject({ code: 'task_failed' })
    expect((await client.sendMessage(CHAT, 'x')).sent).toBe(true)
  })

  it('waits for another process that is using the display', async () => {
    const { desktop, api } = setup([finish({ chats: [] })])
    const lockPath = tempPath('desktop.lock')
    const holder = new FileLock(lockPath, { waitMs: 0, pollMs: 1, sleep: noSleep })
    const release = await holder.acquire()
    let waited = 0
    const lock = new FileLock(lockPath, {
      waitMs: 60_000,
      pollMs: 1,
      sleep: async () => {
        waited++
        expect(api.requests).toHaveLength(0)
        release()
      },
    })
    const client = new KakaoTalkDesktopClient(new ComputerAgent(api, desktop), desktop, { lock, sleep: noSleep })
    expect(await client.listChats()).toEqual([])
    expect(waited).toBe(1)
  })
})
