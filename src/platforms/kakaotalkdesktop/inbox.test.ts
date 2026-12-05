import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chatKey, continuation, InboxStore } from './inbox'
import type { KakaoDesktopChat, KakaoDesktopMessage } from './types'

const msg = (sender: string, text: string, time: string | null = null): KakaoDesktopMessage => ({ sender, text, time })
const row = (name: string, last: string, unread: number, kind: KakaoDesktopChat['kind'] = 'personal') => ({
  name,
  last_message: last,
  time: 'PM 3:50',
  unread,
  kind,
})

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function store() {
  let t = Date.parse('2026-12-05T06:00:00Z')
  const dir = mkdtempSync(join(tmpdir(), 'kk-inbox-'))
  dirs.push(dir)
  const path = join(dir, 'inbox.json')
  return {
    path,
    tick: () => (t += 60_000),
    inbox: new InboxStore(path, () => new Date(t)),
  }
}

describe('continuation', () => {
  it('continues after the ledger tail, or after the part of it a read starts with', () => {
    const ledger = [msg('a', '1'), msg('me', '2'), msg('a', '3')]
    expect(continuation(ledger, [msg('me', '2'), msg('a', '3'), msg('a', '4')])).toBe(2)
    expect(continuation(ledger, [msg('a', '4')])).toBe(-1)
    expect(continuation([], [msg('a', '1')])).toBe(-1)
  })

  it('tells a repeated short reply from the one already stored by its neighbours', () => {
    const ledger = [msg('a', '갈게'), msg('a', 'ㅇㅇ')]
    const read = [msg('a', '갈게'), msg('a', 'ㅇㅇ'), msg('a', '내일 봐'), msg('a', 'ㅇㅇ')]
    expect(continuation(ledger, read)).toBe(2)
  })

  it('counts a repeated tail or a lone repeated bubble as a gap instead of dropping messages', () => {
    const ledger = [msg('a', '어디야'), msg('a', '거의 다 왔어'), msg('a', 'ㅇㅇ')]
    expect(continuation(ledger, [msg('a', '내일 봐'), msg('a', 'ㅇㅇ'), msg('a', '잘 자')])).toBe(-1)
    const twice = [...ledger, msg('a', '잠깐만'), ...ledger]
    expect(continuation(ledger, twice)).toBe(-1)
    expect(continuation([msg('a', 'ㅇㅇ')], [msg('a', 'ㅇㅇ'), msg('a', '뭐해'), msg('a', 'ㅇㅇ')])).toBe(-1)
  })

  it('ignores whitespace and a trailing ellipsis the model may read differently', () => {
    expect(continuation([msg('a', '내일  일곱시에 봐')], [msg('a', '내일 일곱시에 봐...'), msg('a', 'x')])).toBe(1)
  })
})

describe('InboxStore', () => {
  it('flags rows with new activity and remembers them across instances', () => {
    const { inbox, path } = store()
    const first = inbox.updateRows([
      row('민지', '조심히 와', 3),
      row('등산 동호회', '토요일 아침 산행 공지', 3, 'group'),
      row('꽃집', 'x', 0),
    ])
    expect(first.map((r) => [r.name, r.changed])).toEqual([
      ['민지', true],
      ['등산 동호회', true],
      ['꽃집', false],
    ])
    const again = new InboxStore(path).updateRows([row('민지', '조심히 와', 3), row('꽃집', '시안 보내드려요', 1)])
    expect(again.map((r) => r.changed)).toEqual([false, true])
    // Read on the phone: the badge went away, nothing new arrived.
    expect(new InboxStore(path).updateRows([row('민지', '조심히 와', 0)])[0]!.changed).toBe(false)
  })

  it('does not flag a row whose time label aged or whose preview was read with an ellipsis', () => {
    const { inbox } = store()
    inbox.updateRows([row('민지', '주차는 지하 2층', 1)])
    const aged = { ...row('민지', '주차는 지하 2층...', 1), time: '어제' }
    expect(inbox.updateRows([aged])[0]!.changed).toBe(false)
    // A new message shows today's clock time, never "어제".
    expect(inbox.updateRows([{ ...aged, last_message: '도착하면 전화해', time: 'AM 9:12' }])[0]!.changed).toBe(true)
  })

  it('does not flag a short preview read one letter differently on every look while its time stays or ages', () => {
    const { inbox } = store()
    const look = (last: string, time: string, unread = 0) =>
      inbox.updateRows([{ ...row('등산 동호회', last, unread, 'group'), time }])[0]!.changed
    look('잘자요', 'PM 10:53')
    const misread = [
      '잘자여',
      '잘잤여',
      '찰잤여',
      '찰잤유',
      '찰자유',
      '잘자유',
      '잘자야',
      '잘잤야',
      '찰잤야',
      '찰잤요',
      '찰자요',
      '잘자요',
    ]
    const times = [
      'PM 10:53',
      '오후 10:53',
      'PM 10:53',
      '10:53 PM',
      '22:53',
      'PM 10:53',
      '어제',
      '어제',
      '어제',
      '어제',
      '어제',
      '어제',
    ]
    expect(misread.map((last, i) => look(last, times[i]!))).toEqual(Array.from({ length: 12 }, () => false))
    expect(look('내일 봐요', 'AM 8:02')).toBe(true)
    expect(look('내일 봐요', 'AM 8:02', 1)).toBe(true)
    // Read in the morning, then another message: the same minutes in the afternoon.
    look('내일 봐요', '오전 8:02', 0)
    expect(look('석식 맛있었어요', 'PM 8:02')).toBe(true)
  })

  it('keeps one entry per chat when the emoji or a cut-off "..." in its name are read differently', () => {
    const { inbox } = store()
    inbox.updateRows([row('등산 동호회 ⊠⊠⊠⊠', '토요일 아침 산행 공지', 3, 'group')])
    const again = inbox.updateRows([
      row('등산 동호회', '토요일 아침 산행 공지', 3, 'group'),
      row('등산 동호회 🚀🚀 ', '토요일 아침 산행 공지', 3, 'group'),
    ])
    expect(again.map((r) => r.changed)).toEqual([false, false])
    inbox.mergeMessages('등산 동호회 ⊠⊠', [msg('운영진', '토요일 아침 산행 공지')])
    expect(inbox.ledger('등산 동호회 🚀🚀').messages.map((m) => m.text)).toEqual(['토요일 아침 산행 공지'])
    expect(chatKey('Weekend Hiking Clu... ')).toBe('Weekend Hiking Clu')
    expect(chatKey('독서 모임 1번방')).toBe('독서 모임 1번방')
  })

  it('keeps chats named only with emoji apart instead of sharing an empty key', () => {
    const { inbox } = store()
    inbox.mergeMessages(' 🎉🎉 ', [msg('민지', '생일 축하해')])
    expect(chatKey(' 🎉🎉 ')).toBe('🎉🎉')
    expect(inbox.ledger('🎉🎉').messages).toHaveLength(1)
    expect(inbox.ledger('🌸').messages).toEqual([])
  })

  it('does not flag a preview the model read a little differently', () => {
    const { inbox } = store()
    const changed = (last: string, time = 'PM 3:50') =>
      inbox.updateRows([{ ...row('스터디 모임', last, 7, 'group'), time }])[0]!.changed
    changed('오늘 발표 자료 공유드립니다 - 3장부터 보시면 됩니다')
    expect(changed('오늘 발표 자료 공유드립니다. 3장부터 보시면 됩니다.')).toBe(false)
    expect(changed('오늘 발표 자료 공유드랍니다 - 3장부터 보시면 됩니다')).toBe(false)
    expect(changed('오늘 발표 자료 공유드립니다 ⊠⊠')).toBe(false)
    expect(changed('[공지] 오늘 발표 자료 공유드립니다 - 3장부터 보시면 됩니다')).toBe(false)
    // Read on the phone, then a new message came in: the same count, another preview.
    expect(changed('내일 회의는 3시로 옮깁니다', 'PM 4:05')).toBe(true)
    expect(changed('ㅋㅋ', 'PM 4:07')).toBe(true)
    // A preview of only emoji has no letters to find in another preview, nor another in it.
    expect(changed('🎉🎉', 'PM 4:09')).toBe(true)
    expect(changed('사진 잘 받았어요', 'PM 4:10')).toBe(true)
  })

  it('does not take a name read one letter differently for a new chat', () => {
    const { inbox } = store()
    inbox.updateRows([row('등산 동호회', '토요일 아침 산행 공지', 3, 'group'), row('민지', '조심히 와', 0)])
    const again = inbox.updateRows([
      row('등산 동호외', '토요일 아침 산행 공지', 3, 'group'),
      row('등산 동아리', '토요일 아침 산행 공지', 3, 'group'),
      row('민주', '조심히 와', 1),
    ])
    expect(again.map((r) => r.changed)).toEqual([false, true, true])
    // One letter off but another preview: a different chat, or new activity.
    expect(inbox.updateRows([row('등산 동오회', '일요일 산행은 취소합니다', 3, 'group')])[0]!.changed).toBe(true)
  })

  it('stores only messages not seen before and keeps a reported cursor', () => {
    const { inbox, tick } = store()
    inbox.recordSent('민지', '지금 출발해')
    tick()
    const r1 = inbox.mergeMessages('민지', [
      msg('me', '지금 출발해'),
      msg('민지', '조심히 와'),
      msg('민지', '주차는 지하2층', 'PM 3:50'),
    ])
    expect(r1.gap).toBe(false)
    expect(r1.new.map((m) => m.text)).toEqual(['조심히 와', '주차는 지하2층'])
    expect(r1.new[0]!.seen_at).toBe('2026-12-05T06:01:00.000Z')
    // The sent message counts as known to the owner; the replies do not yet.
    expect(r1.unreported.map((m) => m.text)).toEqual(['조심히 와', '주차는 지하2층'])

    expect(inbox.ack('민지').reported).toBe(3)
    tick()
    const r2 = inbox.mergeMessages('민지', [msg('민지', '주차는 지하2층'), msg('민지', '도착하면 전화해')])
    expect(r2.new.map((m) => m.text)).toEqual(['도착하면 전화해'])
    expect(r2.unreported.map((m) => m.text)).toEqual(['도착하면 전화해'])

    const ledger = inbox.ledger('민지', 2)
    expect(ledger.messages.map((m) => m.text)).toEqual(['주차는 지하2층', '도착하면 전화해'])
    expect(ledger.reported).toBe(1)
    expect(ledger.reported_at).toBe('2026-12-05T06:01:00.000Z')
  })

  it('keeps the last 500 messages of a chat and moves the reported cursor with them', () => {
    const { inbox } = store()
    const msgs = Array.from({ length: 510 }, (_, i) => msg('민지', `메시지 ${i}`))
    inbox.mergeMessages('스터디 모임', msgs.slice(0, 300))
    inbox.ack('스터디 모임')
    const r = inbox.mergeMessages('스터디 모임', msgs.slice(297))
    expect(r.gap).toBe(false)
    expect(r.new).toHaveLength(210)
    expect(r.unreported.map((m) => m.text)).toEqual(msgs.slice(300).map((m) => m.text))
    const ledger = inbox.ledger('스터디 모임', 1000)
    expect(ledger.messages).toHaveLength(500)
    expect(ledger.messages[0]!.text).toBe('메시지 10')
    expect(ledger.reported).toBe(290)
  })

  it('stores chats named like Object.prototype members as ordinary chats, also after a reload', () => {
    const { inbox, path } = store()
    const rows = inbox.updateRows([row('constructor', '안녕', 1), row('__proto__', '안녕', 2)])
    expect(rows.map((r) => r.changed)).toEqual([true, true])
    inbox.mergeMessages('toString', [msg('민지', '안녕')])
    const reloaded = new InboxStore(path)
    expect(reloaded.ledger('__proto__').row?.unread).toBe(2)
    expect(reloaded.ledger('toString').messages.map((m) => m.text)).toEqual(['안녕'])
    expect(reloaded.ledger('valueOf').messages).toEqual([])
  })

  it('marks a read that does not overlap the ledger as a gap and keeps it all', () => {
    const { inbox } = store()
    inbox.mergeMessages('꽃집', [msg('꽃집', '안녕하세요')])
    const r = inbox.mergeMessages('꽃집', [msg('꽃집', '시안 보내드립니다'), msg('꽃집', '확인 부탁드려요')])
    expect(r.gap).toBe(true)
    expect(r.new).toHaveLength(2)
    expect(inbox.ledger('없는방')).toEqual({
      chat: '없는방',
      kind: null,
      row: null,
      messages: [],
      reported: 0,
      reported_at: null,
    })
  })
})
