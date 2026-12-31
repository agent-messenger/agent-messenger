import { afterEach, beforeEach, describe, expect, mock, it, spyOn } from 'bun:test'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { BSON, Long } from 'bson'

import * as hooks from '@/shared/pre-send-hook'

import { KakaoTalkClient, KakaoTalkError } from './client'
import { KakaoCredentialManager } from './credential-manager'
import { LocoNotConnectedError, LocoPacketTimeoutError } from './protocol/connection'

// Mock LocoSession at module level
const mockLogin = mock(() => Promise.resolve({}))
const mockGetChatList = mock(() => Promise.resolve({}))
const mockGetChatLogs = mock(() => Promise.resolve({}))
const mockGetChatInfo = mock(() => Promise.resolve({}))
const mockGetChannelInfo = mock(() => Promise.resolve({}))
const mockGetOpenLinkInfo = mock(() => Promise.resolve({}))
const mockGetAllMembers = mock(() => Promise.resolve({}))
const mockGetMembersByIds = mock(() => Promise.resolve({}))
const mockSyncMessages = mock(() => Promise.resolve({}))
const mockSendMessage = mock(() => Promise.resolve({}))
const mockSendReply = mock(() => Promise.resolve({}))
const mockMarkRead = mock(() => Promise.resolve({}))
const mockLeaveChat = mock(() => Promise.resolve({}))
const mockSendTyping = mock(() => Promise.resolve({}))
const mockKickMember = mock(() => Promise.resolve({}))
const mockGetKickList = mock(() => Promise.resolve({}))
const mockDeleteKickListItem = mock(() => Promise.resolve({}))
const mockClose = mock(() => {})
const mockOnClose = mock((_handler: () => void) => {})
const mockOnPush = mock((_handler: (packet: unknown) => void) => {})
const mockShipMedia = mock(() => Promise.resolve({}))
const mockUploadMediaToLoco = mock(() => Promise.resolve({}))
const mockShipMultiMedia = mock(() => Promise.resolve({}))
const mockUploadMultiMediaEntry = mock(() => Promise.resolve({}))
const mockForwardChat = mock(() => Promise.resolve({}))
const mockSendPhotos = mock(() => Promise.resolve({}))

mock.module('./protocol/media-uploader', () => ({
  uploadMediaToLoco: mockUploadMediaToLoco,
  uploadMultiMediaEntry: mockUploadMultiMediaEntry,
}))

mock.module('./protocol/session', () => ({
  LocoSession: class MockLocoSession {
    login = mockLogin
    getChatList = mockGetChatList
    getChatLogs = mockGetChatLogs
    getChatInfo = mockGetChatInfo
    getChannelInfo = mockGetChannelInfo
    getOpenLinkInfo = mockGetOpenLinkInfo
    getAllMembers = mockGetAllMembers
    getMembersByIds = mockGetMembersByIds
    syncMessages = mockSyncMessages
    sendMessage = mockSendMessage
    sendReply = mockSendReply
    markRead = mockMarkRead
    leaveChat = mockLeaveChat
    sendTyping = mockSendTyping
    kickMember = mockKickMember
    getKickList = mockGetKickList
    deleteKickListItem = mockDeleteKickListItem
    shipMedia = mockShipMedia
    shipMultiMedia = mockShipMultiMedia
    forwardChat = mockForwardChat
    sendPhotos = mockSendPhotos
    close = mockClose
    onClose = mockOnClose
    onPush = mockOnPush
  },
}))

function makeLong(n: number): { low: number; high: number } {
  return { low: n, high: 0 }
}

function memberChannelInfo(
  activeMembersCount: number,
  displayMembers: Array<Record<string, unknown>> = [],
  chatId = 100,
) {
  return {
    statusCode: 0,
    body: {
      chatInfo: {
        chatId: makeLong(chatId),
        activeMembersCount,
        displayMembers,
      },
    },
  }
}

function resetAllMocks() {
  mockLogin.mockReset()
  mockGetChatList.mockReset()
  mockGetChatLogs.mockReset()
  mockGetChatInfo.mockReset()
  mockGetChannelInfo.mockReset()
  mockGetOpenLinkInfo.mockReset()
  mockGetAllMembers.mockReset()
  mockGetMembersByIds.mockReset()
  mockSyncMessages.mockReset()
  mockSendMessage.mockReset()
  mockSendReply.mockReset()
  mockMarkRead.mockReset()
  mockLeaveChat.mockReset()
  mockSendTyping.mockReset()
  mockKickMember.mockReset()
  mockGetKickList.mockReset()
  mockDeleteKickListItem.mockReset()
  mockClose.mockReset()
  mockOnClose.mockReset()
  mockOnPush.mockReset()
  mockShipMedia.mockReset()
  mockUploadMediaToLoco.mockReset()
  mockShipMultiMedia.mockReset()
  mockUploadMultiMediaEntry.mockReset()
  mockForwardChat.mockReset()
  mockSendPhotos.mockReset()
}

// LOCO protocol uses plain numbers for chat.c, but Long-like objects for logIds/cursors.
// `i` and `k` are paired arrays — i[n] is the user_id, k[n] is the nickname.
const DEFAULT_LOGIN_RESULT = {
  chatDatas: [
    {
      c: 100,
      t: 1,
      k: ['Alice', 'Bob'],
      i: [1, 2],
      a: 2,
      n: 3,
      o: 1700000000,
      l: { authorId: 1, message: 'hi', sendAt: 1700000000 },
      ll: makeLong(999),
    },
    {
      c: 200,
      t: 2,
      k: ['Charlie'],
      i: [3],
      a: 1,
      n: 0,
      o: 1699999000,
      l: null,
      ll: makeLong(500),
    },
  ],
  lastTokenId: makeLong(0),
  lastChatId: makeLong(0),
  eof: true,
}

const originalConfigDir = process.env['AGENT_MESSENGER_CONFIG_DIR']

describe('KakaoTalkClient', () => {
  let configDir: string

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), 'kakao-client-test-'))
    process.env['AGENT_MESSENGER_CONFIG_DIR'] = configDir
    resetAllMocks()
    // Deep-clone so tests that mutate loginResult.chatDatas (e.g. leaveChat)
    // don't leak into subsequent tests.
    mockLogin.mockResolvedValue(structuredClone(DEFAULT_LOGIN_RESULT))
    mockGetChatLogs.mockResolvedValue({ body: { status: 0, chatLogs: [], eof: true } })
    mockGetChatInfo.mockResolvedValue({ body: { l: makeLong(99999) } })
    mockSyncMessages.mockResolvedValue({ body: { status: 0, isOK: true, chatLogs: [] } })
  })

  afterEach(async () => {
    try {
      expect(mockGetChatInfo).not.toHaveBeenCalled()
    } finally {
      resetAllMocks()
      if (originalConfigDir === undefined) delete process.env['AGENT_MESSENGER_CONFIG_DIR']
      else process.env['AGENT_MESSENGER_CONFIG_DIR'] = originalConfigDir
      await rm(configDir, { recursive: true, force: true })
    }
  })

  describe('constructor', () => {
    it('creates client with required params', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1' })
      expect(client).toBeInstanceOf(KakaoTalkClient)
      client.close()
    })

    it('defaults deviceUuid when not provided', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1' })
      expect(client).toBeInstanceOf(KakaoTalkClient)
      client.close()
    })

    it('throws KakaoTalkError with code missing_token when oauthToken is empty', async () => {
      await expect(new KakaoTalkClient().login({ oauthToken: '', userId: 'user1' })).rejects.toThrow(KakaoTalkError)
      try {
        await new KakaoTalkClient().login({ oauthToken: '', userId: 'user1' })
      } catch (e) {
        expect((e as KakaoTalkError).code).toBe('missing_token')
      }
    })

    it('throws KakaoTalkError with code missing_user_id when userId is empty', async () => {
      await expect(new KakaoTalkClient().login({ oauthToken: 'token', userId: '' })).rejects.toThrow(KakaoTalkError)
      try {
        await new KakaoTalkClient().login({ oauthToken: 'token', userId: '' })
      } catch (e) {
        expect((e as KakaoTalkError).code).toBe('missing_user_id')
      }
    })

    it('preserves invalid_access_token and never continues to LCHATLIST', async () => {
      mockLogin.mockRejectedValue(
        Object.assign(new Error('KakaoTalk LOGINLIST invalid access token (status -950)'), {
          code: 'invalid_access_token',
          serverStatus: -950,
        }),
      )
      const client = await new KakaoTalkClient().login({
        oauthToken: 'expired-access-token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      let error: unknown
      try {
        await client.getChats({ all: true })
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect(error).toMatchObject({ code: 'invalid_access_token', serverStatus: -950 })
      expect(mockGetChatList).not.toHaveBeenCalled()
      expect(mockClose).toHaveBeenCalledTimes(1)
    })

    async function invalidAccessTokenMessageFor(accountId: string, authMethod: 'login' | 'extract'): Promise<string> {
      const manager = new KakaoCredentialManager(configDir)
      const now = new Date().toISOString()
      for (const id of ['current-account', accountId]) {
        await manager.setAccount({
          account_id: id,
          oauth_token: `${id}-token`,
          user_id: id,
          refresh_token: `${id}-refresh`,
          device_uuid: `${id}-device`,
          device_type: 'tablet',
          auth_method: id === accountId ? authMethod : 'login',
          created_at: now,
          updated_at: now,
        })
      }
      mockLogin.mockRejectedValue(
        Object.assign(new Error('KakaoTalk LOGINLIST invalid access token (status -950)'), {
          code: 'invalid_access_token',
          serverStatus: -950,
        }),
      )
      const client = await new KakaoTalkClient().login(undefined, accountId)

      const error = await client.getChats().catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: 'invalid_access_token', serverStatus: -950 })
      return (error as Error).message
    }

    it('names the selected account in the invalid_access_token recovery command', async () => {
      const message = await invalidAccessTokenMessageFor('selected-account', 'login')

      expect(message).toContain('agent-kakaotalk auth refresh --account selected-account')
      expect(message).toContain('agent-kakaotalk auth login')
    })

    it('points an extracted desktop credential at auth login instead of auth refresh', async () => {
      const message = await invalidAccessTokenMessageFor('desktop-account', 'extract')

      expect(message).toContain('agent-kakaotalk auth login')
      expect(message).not.toContain('auth refresh')
    })

    it('preserves other typed LOGINLIST rejections', async () => {
      mockLogin.mockRejectedValue(
        Object.assign(new Error('KakaoTalk LOGINLIST rejected (status -777)'), {
          code: 'login_rejected',
          serverStatus: -777,
        }),
      )
      const client = await new KakaoTalkClient().login({
        oauthToken: 'rejected-access-token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      await expect(client.getChats()).rejects.toMatchObject({ code: 'login_rejected', serverStatus: -777 })
      expect(mockGetChatList).not.toHaveBeenCalled()
    })

    it('keeps interrupted LOGINLIST connections classified as login_failed', async () => {
      mockLogin.mockRejectedValue(new Error('KakaoTalk LOGINLIST transport failed: connection closed'))
      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      await expect(client.getChats()).rejects.toMatchObject({ code: 'login_failed' })
      expect(mockGetChatList).not.toHaveBeenCalled()
    })
  })

  describe('sync state', () => {
    it('quarantines a truncated sync state and rebuilds it from LOGINLIST', async () => {
      const statePath = join(configDir, 'kakaotalk-sync-state-device1.json')
      const truncated = '{\n  "version": 2,\n  "revision": 7,\n  "chatIds": ['
      await writeFile(statePath, truncated)
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const chats = await client.getChats()

      expect(chats).toHaveLength(2)
      expect(mockLogin).toHaveBeenCalledWith('token', 'user1', 'device1', undefined, 'tablet')
      const corruptFiles = (await readdir(configDir)).filter((name) => name.endsWith('.corrupt'))
      expect(corruptFiles).toHaveLength(1)
      expect(await readFile(join(configDir, corruptFiles[0]), 'utf-8')).toBe(truncated)
      expect(JSON.parse(await readFile(statePath, 'utf-8'))).toMatchObject({
        version: 2,
        chatIds: [makeLong(100), makeLong(200)],
        maxIds: [makeLong(999), makeLong(500)],
      })
      client.close()
    })
  })

  describe('getChats', () => {
    it('returns formatted chats from login snapshot', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      expect(chats).toHaveLength(2)
      expect(chats[0].display_name).toBe('Alice, Bob')
      expect(chats[0].title).toBeNull()
      expect(chats[0].active_members).toBe(2)
      expect(chats[0].unread_count).toBe(3)
      expect(chats[0].last_message).toEqual({
        author_id: 1,
        author_name: 'Alice',
        message: 'hi',
        sent_at: 1700000000,
      })
      expect(chats[1].display_name).toBe('Charlie')
      expect(chats[1].title).toBeNull()
      expect(chats[1].last_message).toBeNull()

      client.close()
    })

    it('preserves an unknown non-empty string type from the login snapshot', async () => {
      mockLogin.mockResolvedValue({
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [{ ...DEFAULT_LOGIN_RESULT.chatDatas[0], t: 'FutureChat' }],
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      await expect(client.getChats()).resolves.toMatchObject([{ type: 'FutureChat' }])

      client.close()
    })

    for (const invalidType of ['', true] as const) {
      it(`rejects invalid ${JSON.stringify(invalidType)} type from the login snapshot`, async () => {
        mockLogin.mockResolvedValue({
          ...DEFAULT_LOGIN_RESULT,
          chatDatas: [{ ...DEFAULT_LOGIN_RESULT.chatDatas[0], t: invalidType }],
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        await expect(client.getChats()).rejects.toMatchObject({ code: 'get_chats_failed' })

        client.close()
      })
    }

    it('populates last_message.author_name from paired chat.i / chat.k arrays', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      expect(chats[0].last_message?.author_name).toBe('Alice')
    })

    it('returns null author_name when authorId is not in the paired arrays', async () => {
      const customLogin = {
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [
          {
            c: 100,
            t: 1,
            k: ['Alice'],
            i: [1],
            a: 1,
            n: 0,
            o: 1700000000,
            l: { authorId: 99, message: 'from a stranger', sendAt: 1700000000 },
            ll: makeLong(999),
          },
        ],
      }
      mockLogin.mockResolvedValue(customLogin)

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      expect(chats[0].last_message?.author_id).toBe(99)
      expect(chats[0].last_message?.author_name).toBeNull()
    })

    it('returns null author_name when chat.i is missing (no paired data)', async () => {
      const customLogin = {
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [
          {
            c: 100,
            t: 1,
            k: ['Alice'],
            a: 1,
            n: 0,
            o: 1700000000,
            l: { authorId: 1, message: 'hi', sendAt: 1700000000 },
            ll: makeLong(999),
          },
        ],
      }
      mockLogin.mockResolvedValue(customLogin)

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      expect(chats[0].last_message?.author_name).toBeNull()
    })

    it('does not call CHATINFO when resolveTitles is not set (default behavior preserved)', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()

      expect(mockGetChannelInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('resolves user-set titles via CHATINFO when resolveTitles=true', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        body: {
          chatInfo: {
            chatMetas: [
              { type: 1, content: '{"notice":"hello"}', revision: makeLong(1), updatedAt: 0 },
              { type: 3, content: 'Renamed Chat', revision: makeLong(2), updatedAt: 0 },
            ],
          },
        },
      })
      mockGetChannelInfo.mockResolvedValueOnce({
        body: {
          chatInfo: {
            chatMetas: [],
          },
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ resolveTitles: true })

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(2)
      expect(chats[0].title).toBe('Renamed Chat')
      expect(chats[0].display_name).toBe('Alice, Bob')
      expect(chats[1].title).toBeNull()
      expect(chats[1].display_name).toBe('Charlie')

      client.close()
    })

    it('returns null title when chatInfo or chatMetas is missing', async () => {
      mockGetChannelInfo.mockResolvedValue({ body: {} })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ resolveTitles: true })

      for (const chat of chats) {
        expect(chat.title).toBeNull()
      }

      client.close()
    })

    it('swallows CHATINFO failures and returns null title (does not poison list)', async () => {
      mockGetChannelInfo.mockRejectedValueOnce(new Error('CHATINFO timed out'))
      mockGetChannelInfo.mockResolvedValueOnce({
        body: { chatInfo: { chatMetas: [{ type: 3, content: 'OK Title' }] } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ resolveTitles: true })

      expect(chats).toHaveLength(2)
      expect(chats[0].title).toBeNull()
      expect(chats[1].title).toBe('OK Title')

      client.close()
    })

    it('ignores empty-string title content and returns null', async () => {
      mockGetChannelInfo.mockResolvedValue({
        body: { chatInfo: { chatMetas: [{ type: 3, content: '' }] } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ resolveTitles: true })

      for (const chat of chats) {
        expect(chat.title).toBeNull()
      }

      client.close()
    })

    it('resolves open-chat titles via INFOLINK fallback in batch resolveTitles=true path', async () => {
      // Mixed login snapshot: regular chat (uses CHATINFO TITLE meta), open chat
      // with TITLE meta (CHATINFO only), open chat without TITLE meta (CHATINFO
      // empty + INFOLINK fallback). Verifies the batch path wires open-chat
      // fallback correctly — previously only the single-chat getChatTitle()
      // path was covered.
      const mixedLogin = {
        chatDatas: [
          {
            c: 100,
            t: 1,
            k: ['Alice'],
            i: [1],
            a: 1,
            n: 0,
            o: 1700000003,
            l: null,
            ll: makeLong(1),
          },
          {
            c: 500,
            t: 'OM',
            li: makeLong(7777),
            k: ['User1'],
            i: [10],
            a: 1,
            n: 0,
            o: 1700000002,
            l: null,
            ll: makeLong(2),
          },
          {
            c: 600,
            t: 'OD',
            li: makeLong(8888),
            k: ['User2'],
            i: [20],
            a: 1,
            n: 0,
            o: 1700000001,
            l: null,
            ll: makeLong(3),
          },
        ],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(mixedLogin)

      // CHATINFO is fired in parallel for all 3 chats; mock by chatId so order
      // doesn't matter (Promise.all resolves in fire order, not array order).
      mockGetChannelInfo.mockImplementation((chatId: { low: number; high: number }) => {
        switch (chatId.low) {
          case 100:
            return Promise.resolve({ body: { chatInfo: { chatMetas: [{ type: 3, content: 'Regular Title' }] } } })
          case 500:
            return Promise.resolve({ body: { chatInfo: { chatMetas: [{ type: 3, content: 'Open With Title' }] } } })
          case 600:
            return Promise.resolve({ body: { chatInfo: { chatMetas: [] } } })
          default:
            return Promise.resolve({ body: {} })
        }
      })
      mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Link Name' }] } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ resolveTitles: true })

      const byId = Object.fromEntries(chats.map((c) => [c.chat_id, c]))
      expect(byId['100'].title).toBe('Regular Title')
      expect(byId['500'].title).toBe('Open With Title')
      expect(byId['600'].title).toBe('Open Link Name')

      // INFOLINK fires only for the open chat that lacked a TITLE meta — not
      // for the regular chat (skipped by isOpenChat) and not for the open
      // chat that already had a TITLE (skipped by short-circuit).
      expect(mockGetOpenLinkInfo).toHaveBeenCalledTimes(1)
      const [linkIds] = mockGetOpenLinkInfo.mock.calls[0] as [Array<{ low: number; high: number }>]
      expect(linkIds).toHaveLength(1)
      expect(linkIds[0]).toMatchObject({ low: 8888, high: 0 })

      client.close()
    })

    it('sorts chats by recency (o field descending)', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      // chat 100 has o=1700000000, chat 200 has o=1699999000
      expect(chats[0].chat_id).toBe('100')
      expect(chats[1].chat_id).toBe('200')

      client.close()
    })

    it('filters by search term', async () => {
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { chatDatas: [], eof: true } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'alice' })

      expect(chats).toHaveLength(1)
      expect(chats[0].display_name).toBe('Alice, Bob')

      client.close()
    })

    it('does not fetch or match titles for search without resolveTitles', async () => {
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { chatDatas: [], eof: true } })
      mockGetChannelInfo.mockResolvedValue({
        body: { chatInfo: { chatMetas: [{ type: 3, content: 'Project Standup' }] } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'standup' })

      expect(chats).toEqual([])
      expect(mockGetChannelInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('matches room titles or member names when search is combined with resolveTitles', async () => {
      mockGetChatList.mockResolvedValue({ statusCode: 0, body: { chatDatas: [], eof: true } })
      mockGetChannelInfo.mockImplementation((chatId: { low: number }) =>
        Promise.resolve({
          body: { chatInfo: { chatMetas: chatId.low === 200 ? [{ type: 3, content: 'Project Standup' }] : [] } },
        }),
      )

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const byTitle = await client.getChats({ search: 'STANDUP', resolveTitles: true })
      const byMember = await client.getChats({ search: 'charlie', resolveTitles: true })
      const noMatch = await client.getChats({ search: 'nobody', resolveTitles: true })

      expect(byTitle.map((chat) => [chat.chat_id, chat.title, chat.display_name])).toEqual([
        ['200', 'Project Standup', 'Charlie'],
      ])
      expect(byMember).toEqual(byTitle)
      expect(noMatch).toEqual([])

      client.close()
    })

    it('matches an open chat by its open link name when search is combined with resolveTitles', async () => {
      mockLogin.mockResolvedValue({
        ...structuredClone(DEFAULT_LOGIN_RESULT),
        chatDatas: [
          { c: 500, t: 'OM', li: makeLong(7777), k: ['User1'], i: [10], a: 1, n: 0, o: 1, l: null, ll: makeLong(1) },
        ],
      })
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { chatDatas: [], eof: true } })
      mockGetChannelInfo.mockResolvedValueOnce({ body: { chatInfo: { chatMetas: [] } } })
      mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Link Name' }] } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'open link', resolveTitles: true })

      expect(chats.map((chat) => [chat.chat_id, chat.title])).toEqual([['500', 'Open Link Name']])

      client.close()
    })

    it('still matches member names when a title lookup fails during search', async () => {
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { chatDatas: [], eof: true } })
      mockGetChannelInfo.mockImplementation((chatId: { low: number }) =>
        chatId.low === 100
          ? Promise.reject(new Error('CHATINFO timed out'))
          : Promise.resolve({ body: { chatInfo: { chatMetas: [{ type: 3, content: 'Alice Fan Club' }] } } }),
      )

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'alice', resolveTitles: true })

      expect(chats.map((chat) => [chat.chat_id, chat.title])).toEqual([
        ['100', null],
        ['200', 'Alice Fan Club'],
      ])

      client.close()
    })

    it('looks up one title per room, at most 5 at a time, when search is combined with resolveTitles', async () => {
      const rooms = Array.from({ length: 300 }, (_, i) => ({
        c: i + 1,
        t: 'MultiChat',
        k: [`Member ${i + 1}`],
        i: [i + 1],
        a: 3,
        n: 0,
        o: i + 1,
        l: null,
        ll: makeLong(1),
      }))
      mockLogin.mockResolvedValue({ ...structuredClone(DEFAULT_LOGIN_RESULT), chatDatas: rooms.slice(0, 100) })
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { chatDatas: rooms, eof: true } })
      let inFlight = 0
      let peak = 0
      mockGetChannelInfo.mockImplementation(async (chatId: { low: number }) => {
        peak = Math.max(peak, ++inFlight)
        await new Promise((resolve) => setTimeout(resolve, 1))
        inFlight--
        return {
          body: { chatInfo: { chatMetas: chatId.low === 250 ? [{ type: 3, content: 'Project Standup' }] : [] } },
        }
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'standup', resolveTitles: true })

      expect(chats.map((chat) => chat.chat_id)).toEqual(['250'])
      expect(mockGetChannelInfo).toHaveBeenCalledTimes(300)
      expect(peak).toBe(5)

      client.close()
    })

    it('falls back to LCHATLIST when login snapshot is empty (new device)', async () => {
      // given — LOGINLIST returns empty chatDatas with eof:true (new device scenario)
      const emptyLoginResult = {
        chatDatas: [],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(emptyLoginResult)

      mockGetChatList.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatDatas: [
            {
              c: 100,
              t: 1,
              k: ['Alice', 'Bob'],
              a: 2,
              n: 3,
              o: 1700000000,
              l: { authorId: 1, message: 'hi', sendAt: 1700000000 },
              ll: makeLong(999),
            },
            {
              c: 200,
              t: 2,
              k: ['Charlie'],
              a: 1,
              n: 0,
              o: 1699999000,
              l: null,
              ll: makeLong(500),
            },
          ],
          lastTokenId: makeLong(1),
          lastChatId: makeLong(200),
          eof: true,
        },
      })

      // when — default chat list (no --all flag)
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats()

      // then — fetched via LCHATLIST despite eof:true and no --all
      expect(chats).toHaveLength(2)
      expect(mockGetChatList).toHaveBeenCalledTimes(1)
      expect(chats[0].display_name).toBe('Alice, Bob')
      expect(chats[1].display_name).toBe('Charlie')

      client.close()
    })

    it('does not call LCHATLIST when login snapshot has chats', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()

      expect(mockGetChatList).not.toHaveBeenCalled()

      client.close()
    })

    it('paginates when all=true and not eof', async () => {
      const loginResult = {
        ...DEFAULT_LOGIN_RESULT,
        eof: false,
      }
      mockLogin.mockResolvedValue(loginResult)

      mockGetChatList.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatDatas: [
            {
              c: 300,
              t: 1,
              k: ['Dave'],
              a: 1,
              n: 0,
              o: 1698000000,
              l: null,
              ll: makeLong(100),
            },
          ],
          lastTokenId: makeLong(1),
          lastChatId: makeLong(300),
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ all: true })

      expect(chats).toHaveLength(3)
      expect(mockGetChatList).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('deduplicates chats by id', async () => {
      const loginResult = {
        ...DEFAULT_LOGIN_RESULT,
        eof: false,
      }
      mockLogin.mockResolvedValue(loginResult)

      // Return a chat with same ID as login result
      mockGetChatList.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatDatas: [
            {
              c: 100, // Same as first login chat
              t: 1,
              k: ['Alice', 'Bob'],
              a: 2,
              n: 0,
              o: 1700000000,
              l: null,
              ll: makeLong(999),
            },
          ],
          lastTokenId: makeLong(1),
          lastChatId: makeLong(100),
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ all: true })

      expect(chats).toHaveLength(2) // Not 3 — deduped
      client.close()
    })

    it('normalizes Long-like chat ids from LCHATLIST pages', async () => {
      const loginResult = {
        ...DEFAULT_LOGIN_RESULT,
        eof: false,
      }
      mockLogin.mockResolvedValue(loginResult)

      mockGetChatList.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatDatas: [
            {
              c: makeLong(300),
              t: 1,
              k: ['Dave'],
              i: [4],
              a: 1,
              n: 0,
              o: 1698000000,
              l: { authorId: 4, message: 'from paginated chat', sendAt: 1698000000 },
              ll: makeLong(100),
            },
          ],
          lastTokenId: makeLong(1),
          lastChatId: makeLong(300),
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ all: true })

      const paginatedChat = chats.find((chat) => chat.chat_id === '300')
      expect(paginatedChat?.chat_id).toBe('300')
      expect(paginatedChat?.display_name).toBe('Dave')
      expect(paginatedChat?.last_message?.author_name).toBe('Dave')
      expect(chats.some((chat) => chat.chat_id === '[object Object]')).toBe(false)

      client.close()
    })

    it('collects every LCHATLIST page until an explicit EOF', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, eof: false })
      mockGetChatList
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            chatDatas: [
              {
                c: 300,
                t: 1,
                k: ['Dave'],
                i: [4],
                a: 1,
                n: 0,
                o: 1698000000,
                l: null,
                ll: makeLong(100),
              },
            ],
            lastTokenId: makeLong(1),
            lastChatId: makeLong(300),
            eof: false,
          },
        })
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            chatDatas: [
              {
                c: 400,
                t: 1,
                k: ['Erin'],
                i: [5],
                a: 1,
                n: 0,
                o: 1697000000,
                l: null,
                ll: makeLong(90),
              },
            ],
            lastTokenId: makeLong(2),
            lastChatId: makeLong(400),
            eof: true,
          },
        })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ all: true })

      expect(chats.map((chat) => chat.chat_id)).toEqual(['100', '200', '300', '400'])
      expect(mockGetChatList).toHaveBeenCalledTimes(2)

      client.close()
    })

    it('starts an explicit full listing at zero even when the login snapshot is EOF', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, chatDatas: [], lastTokenId: makeLong(77), eof: true })
      mockGetChatList.mockResolvedValueOnce({ statusCode: 0, body: { status: 0, chatDatas: [], eof: true } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(await client.getChats({ all: true })).toEqual([])
      expect(mockGetChatList).toHaveBeenCalledWith(Long.ZERO, Long.ZERO)
      client.close()
    })

    it('advances LCHATLIST pagination when cursor fields are plain numbers', async () => {
      // LOCO sends lastTokenId/lastChatId as plain numbers when they fit in a safe
      // integer (bson promotes them). The mocked session ignores its arguments, so
      // asserting only on the collected chats would pass even while every request
      // re-sent cursor 0. Assert on the cursor that actually reaches getChatList.
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, lastTokenId: 7, lastChatId: 200, eof: false })
      mockGetChatList
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            chatDatas: [
              {
                c: 300,
                t: 1,
                k: ['Dave'],
                i: [4],
                a: 1,
                n: 0,
                o: 1698000000,
                l: null,
                ll: makeLong(100),
              },
            ],
            lastTokenId: 8,
            lastChatId: 300,
            eof: false,
          },
        })
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            chatDatas: [
              {
                c: 400,
                t: 1,
                k: ['Erin'],
                i: [5],
                a: 1,
                n: 0,
                o: 1697000000,
                l: null,
                ll: makeLong(90),
              },
            ],
            lastTokenId: 9,
            lastChatId: 400,
            eof: true,
          },
        })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ all: true })

      expect(chats.map((chat) => chat.chat_id)).toEqual(['100', '200', '300', '400'])
      expect(mockGetChatList).toHaveBeenCalledTimes(2)
      const cursors = mockGetChatList.mock.calls.map((call) => (call as unknown[]).map((v) => String(v)))
      expect(cursors).toEqual([
        ['0', '0'],
        ['8', '300'],
      ])

      client.close()
    })

    it('fails closed when LCHATLIST has a nonzero response status', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, eof: false })
      mockGetChatList.mockResolvedValueOnce({
        statusCode: 503,
        body: { status: 0, chatDatas: [], lastTokenId: makeLong(1), lastChatId: makeLong(300), eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChats({ all: true })).rejects.toMatchObject({
        code: 'get_chats_failed',
        responseFailureKind: 'provider_rejection',
        serverStatus: 503,
      })

      client.close()
    })

    it('fails closed on an empty non-EOF LCHATLIST page', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, eof: false })
      mockGetChatList.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: 0, chatDatas: [], lastTokenId: makeLong(1), lastChatId: makeLong(300), eof: false },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChats({ all: true })).rejects.toMatchObject({ code: 'get_chats_failed' })
      expect(mockGetChatList).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('fails closed when LCHATLIST reaches the page cap without EOF', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, eof: false })
      let page = 0
      mockGetChatList.mockImplementation(async () => {
        page++
        return {
          statusCode: 0,
          body: {
            status: 0,
            chatDatas: [
              {
                c: 1000 + page,
                t: 1,
                k: [`Room ${page}`],
                i: [1000 + page],
                a: 1,
                n: 0,
                o: 1600000000 - page,
                l: null,
                ll: makeLong(page),
              },
            ],
            lastTokenId: makeLong(page),
            lastChatId: makeLong(1000 + page),
            eof: false,
          },
        }
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChats({ all: true })).rejects.toMatchObject({ code: 'get_chats_failed' })
      expect(mockGetChatList).toHaveBeenCalledTimes(50)

      client.close()
    })

    it('preserves non-all search compatibility on an empty non-EOF page', async () => {
      mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, eof: false })
      mockGetChatList.mockResolvedValueOnce({
        body: { chatDatas: [], lastTokenId: makeLong(1), lastChatId: makeLong(300), eof: false },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chats = await client.getChats({ search: 'Alice' })

      expect(chats.map((chat) => chat.chat_id)).toEqual(['100'])
      expect(mockGetChatList).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('wraps errors as KakaoTalkError', async () => {
      mockLogin.mockRejectedValue(new Error('Connection refused'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.getChats()).rejects.toThrow(KakaoTalkError)

      // Reset for second attempt
      mockLogin.mockRejectedValue(new Error('Connection refused'))
      try {
        await client.getChats()
      } catch (e) {
        expect((e as KakaoTalkError).code).toBe('login_failed')
      }

      client.close()
    })

    it('exposes getChatTitle() for single-chat title resolution', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        body: { chatInfo: { chatMetas: [{ type: 3, content: 'Direct Lookup' }] } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('100')

      expect(title).toBe('Direct Lookup')
      expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('getChatTitle() returns null on CHATINFO failure', async () => {
      mockGetChannelInfo.mockRejectedValueOnce(new Error('Network error'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('100')

      expect(title).toBeNull()

      client.close()
    })

    it('getChatTitle() returns null on invalid chatId without contacting LOCO', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('not-a-number')

      expect(title).toBeNull()
      expect(mockGetChannelInfo).not.toHaveBeenCalled()
      expect(mockLogin).not.toHaveBeenCalled()

      client.close()
    })

    it('falls back to INFOLINK link name for open chats with no TITLE meta', async () => {
      const openChatLogin = {
        chatDatas: [
          {
            c: 500,
            t: 'OM',
            li: makeLong(7777),
            k: ['User1', 'User2'],
            i: [10, 20],
            a: 2,
            n: 0,
            o: 1700000000,
            l: null,
            ll: makeLong(1),
          },
        ],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(openChatLogin)
      mockGetChannelInfo.mockResolvedValueOnce({ body: { chatInfo: { chatMetas: [] } } })
      mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Group Title' }] } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('500')

      expect(title).toBe('Open Group Title')
      expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)
      expect(mockGetOpenLinkInfo).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('does not call INFOLINK for non-open chats (regular MultiChat)', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({ body: { chatInfo: { chatMetas: [] } } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('100')

      expect(title).toBeNull()
      expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('does not call INFOLINK when CHATINFO already returned a TITLE meta', async () => {
      const openChatLogin = {
        chatDatas: [
          {
            c: 500,
            t: 'OM',
            li: makeLong(7777),
            k: [],
            i: [],
            a: 1,
            n: 0,
            o: 1700000000,
            l: null,
            ll: makeLong(1),
          },
        ],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(openChatLogin)
      mockGetChannelInfo.mockResolvedValueOnce({
        body: { chatInfo: { chatMetas: [{ type: 3, content: 'User Set Title' }] } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('500')

      expect(title).toBe('User Set Title')
      expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('returns null when INFOLINK fails for open chats', async () => {
      const openChatLogin = {
        chatDatas: [
          {
            c: 500,
            t: 'OD',
            li: makeLong(7777),
            k: [],
            i: [],
            a: 1,
            n: 0,
            o: 1700000000,
            l: null,
            ll: makeLong(1),
          },
        ],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(openChatLogin)
      mockGetChannelInfo.mockResolvedValueOnce({ body: { chatInfo: { chatMetas: [] } } })
      mockGetOpenLinkInfo.mockRejectedValueOnce(new Error('INFOLINK timeout'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('500')

      expect(title).toBeNull()

      client.close()
    })

    it('returns null when open chat has no link id (li missing)', async () => {
      const openChatLogin = {
        chatDatas: [
          {
            c: 500,
            t: 'OM',
            k: [],
            i: [],
            a: 1,
            n: 0,
            o: 1700000000,
            l: null,
            ll: makeLong(1),
          },
        ],
        lastTokenId: makeLong(0),
        lastChatId: makeLong(0),
        eof: true,
      }
      mockLogin.mockResolvedValue(openChatLogin)
      mockGetChannelInfo.mockResolvedValueOnce({ body: { chatInfo: { chatMetas: [] } } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const title = await client.getChatTitle('500')

      expect(title).toBeNull()
      expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

      client.close()
    })

    describe('open chat title without a link id in the login snapshot', () => {
      it.each([
        ['absent from the snapshot', []],
        [
          'present without li',
          [{ c: 500, t: 'OM', k: [], i: [], a: 1, n: 0, o: 1700000000, l: null, ll: makeLong(1) }],
        ],
      ])('reads the link id from the CHATINFO response when the room is %s', async (_label, chatDatas) => {
        mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, chatDatas })
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo: { chatId: 500, type: 'OM', li: 474619593, chatMetas: [] } },
        })
        mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Group Title' }] } })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const title = await client.getChatTitle('500')

        expect(title).toBe('Open Group Title')
        expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)
        expect(mockGetOpenLinkInfo).toHaveBeenCalledTimes(1)
        expect(mockGetOpenLinkInfo).toHaveBeenCalledWith([Long.fromNumber(474619593)])

        client.close()
      })

      it('prefers the snapshot link id when both are present', async () => {
        mockLogin.mockResolvedValue({
          ...DEFAULT_LOGIN_RESULT,
          chatDatas: [{ c: 500, t: 'OM', li: makeLong(7777), k: [], i: [], a: 1, n: 0, o: 1700000000, l: null }],
        })
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo: { chatId: 500, type: 'OM', li: 8888, chatMetas: [] } },
        })
        mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Group Title' }] } })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const title = await client.getChatTitle('500')

        expect(title).toBe('Open Group Title')
        expect(mockGetOpenLinkInfo).toHaveBeenCalledWith([Long.fromNumber(7777)])

        client.close()
      })

      it('does not call INFOLINK when CHATINFO reports a regular chat', async () => {
        mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, chatDatas: [] })
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo: { chatId: 500, type: 'MultiChat', li: 474619593, chatMetas: [] } },
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const title = await client.getChatTitle('500')

        expect(title).toBeNull()
        expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

        client.close()
      })

      it.each([
        ['missing', undefined],
        ['zero', 0],
      ])('returns null without INFOLINK when the CHATINFO link id is %s', async (_label, li) => {
        mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, chatDatas: [] })
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo: { chatId: 500, type: 'OD', li, chatMetas: [] } },
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const title = await client.getChatTitle('500')

        expect(title).toBeNull()
        expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

        client.close()
      })

      it('returns null without INFOLINK when CHATINFO fails and the room is absent', async () => {
        mockLogin.mockResolvedValue({ ...DEFAULT_LOGIN_RESULT, chatDatas: [] })
        mockGetChannelInfo.mockRejectedValueOnce(new Error('Network error'))

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const title = await client.getChatTitle('500')

        expect(title).toBeNull()
        expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

        client.close()
      })

      it('resolves open chat titles from CHATINFO in getChats({ resolveTitles })', async () => {
        mockLogin.mockResolvedValue({
          ...DEFAULT_LOGIN_RESULT,
          chatDatas: [{ c: 500, t: 'OM', k: [], i: [], a: 1, n: 0, o: 1700000000, l: null, ll: makeLong(1) }],
        })
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo: { chatId: 500, type: 'OM', li: 474619593, chatMetas: [] } },
        })
        mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Group Title' }] } })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const chats = await client.getChats({ resolveTitles: true })

        expect(chats.find((chat) => chat.chat_id === '500')?.title).toBe('Open Group Title')
        expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)

        client.close()
      })
    })

    it('wraps getChatList failure as KakaoTalkError with code get_chats_failed', async () => {
      const loginResult = { ...DEFAULT_LOGIN_RESULT, eof: false }
      mockLogin.mockResolvedValue(loginResult)
      mockGetChatList.mockRejectedValue(new Error('Network error'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getChats({ all: true })
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_chats_failed')
      }

      client.close()
    })
  })

  describe('getChat', () => {
    it('returns one fully normalized late chat from read-only CHATINFO', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(300),
            type: 11,
            left: false,
            activeMembersCount: 2,
            newMessageCount: 4,
            invalidNewMessageCount: false,
            lastLogId: makeLong(77),
            lastSeenLogId: makeLong(73),
            lastChatLog: {
              logId: makeLong(77),
              authorId: 42,
              type: 1,
              message: 'latest',
              sendAt: 1700000077,
            },
            displayMembers: [
              { userId: makeLong(42), nickName: 'Alice' },
              { userId: makeLong(43), nickName: 'Bob' },
            ],
            chatMetas: [{ type: 3, content: 'Late room' }],
            pushAlert: true,
          },
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const chat = await client.getChat('300')

      expect(chat).toEqual({
        chat_id: '300',
        type: 11,
        display_name: 'Alice, Bob',
        title: 'Late room',
        active_members: 2,
        unread_count: 4,
        last_message: {
          author_id: 42,
          author_name: 'Alice',
          message: 'latest',
          sent_at: 1700000077,
        },
      })

      client.close()
    })

    it('classifies an explicit CHATINFO header rejection without exposing response contents', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({ statusCode: 403, body: {} })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'provider_rejection',
        responseFailureKind: 'provider_rejection',
        responseStatusSource: 'packet',
        serverStatus: 403,
      })

      client.close()
    })

    it('classifies an explicit CHATINFO body rejection and preserves its numeric status', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({ statusCode: 0, body: { status: -404 } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'provider_rejection',
        responseFailureKind: 'provider_rejection',
        responseStatusSource: 'body',
        serverStatus: -404,
      })

      client.close()
    })

    it('does not expose rejected CHATINFO body contents through public error metadata', async () => {
      const secretSentinel = 'secret-sentinel-do-not-emit'
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: -404, secret: secretSentinel },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      let error: unknown
      try {
        await client.getChat('300')
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      const publicError = error as KakaoTalkError
      expect(publicError).toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'provider_rejection',
        responseFailureKind: 'provider_rejection',
        responseStatusSource: 'body',
        serverStatus: -404,
      })
      expect(publicError.message).not.toContain(secretSentinel)
      expect(JSON.stringify(publicError)).not.toContain(secretSentinel)
      expect(JSON.stringify(publicError.cause)).not.toContain(secretSentinel)

      client.close()
    })

    it('classifies synthetic connection-close status -1 as transient rather than provider rejection', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({ statusCode: -1, body: { error: 'connection closed' } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'synthetic_connection_close',
        responseFailureKind: 'transient_or_unknown',
        responseStatusSource: 'packet',
        serverStatus: -1,
      })

      client.close()
    })

    it('does not classify status -1 with a nonmatching body as a synthetic connection close', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({ statusCode: -1, body: { error: 'provider rejected' } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'provider_rejection',
        responseFailureKind: 'provider_rejection',
        responseStatusSource: 'packet',
        serverStatus: -1,
      })

      client.close()
    })

    it('classifies a thrown CHATINFO transport failure as transient or unknown', async () => {
      const secretSentinel = 'secret-transport-body-do-not-emit'
      mockGetChannelInfo.mockRejectedValueOnce(
        Object.assign(new Error('socket unavailable'), { body: { secret: secretSentinel } }),
      )

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      let error: unknown
      try {
        await client.getChat('300')
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect(error).toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'transport_or_unknown',
        responseFailureKind: 'transient_or_unknown',
      })
      const serialized = JSON.stringify(error)
      expect(serialized).not.toContain(secretSentinel)
      expect(serialized).not.toContain('body')
      expect(serialized).not.toContain('message')
      expect(serialized).not.toContain('cause')

      client.close()
    })

    it('classifies a successful CHATINFO response without chatInfo as structurally absent', async () => {
      const secretSentinel = 'secret-chat-body-do-not-emit'
      mockGetChannelInfo.mockResolvedValueOnce({ statusCode: 0, body: { secret: secretSentinel } })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      let error: unknown
      try {
        await client.getChat('300')
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect(error).toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'chat_info_absent',
        responseFailureKind: 'transient_or_unknown',
      })
      const serialized = JSON.stringify(error)
      expect(serialized).not.toContain(secretSentinel)
      expect(serialized).not.toContain('body')
      expect(serialized).not.toContain('message')
      expect(serialized).not.toContain('cause')

      client.close()
    })

    it('classifies a successful CHATINFO response with null chatInfo as structurally absent', async () => {
      const secretSentinel = 'secret-null-chat-body-do-not-emit'
      const chatIdSentinel = '987654321012345678'
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { chatInfo: null, secret: secretSentinel },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      let error: unknown
      try {
        await client.getChat(chatIdSentinel)
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect(error).toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'chat_info_absent',
        responseFailureKind: 'transient_or_unknown',
      })
      const serialized = JSON.stringify(error)
      expect(serialized).not.toContain(secretSentinel)
      expect(serialized).not.toContain('body')
      expect(serialized).not.toContain('message')
      expect(serialized).not.toContain('cause')
      expect(serialized).not.toContain('chatId')
      expect(serialized).not.toContain(chatIdSentinel)

      client.close()
    })

    it('classifies exact CHATINFO left=true as structurally absent without exposing response contents', async () => {
      const secretSentinel = 'secret-left-chat-body-do-not-emit'
      const nativeChatIdSentinel = '987654321'
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            left: true,
            chatId: makeLong(Number(nativeChatIdSentinel)),
            secret: secretSentinel,
          },
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      let error: unknown
      try {
        await client.getChat(nativeChatIdSentinel)
      } catch (cause) {
        error = cause
      }

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect(error).toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'chat_info_absent',
        responseFailureKind: 'transient_or_unknown',
      })
      const publicError = error as KakaoTalkError
      const serialized = JSON.stringify(publicError)
      expect(publicError.message).not.toContain(secretSentinel)
      expect(publicError.message).not.toContain(nativeChatIdSentinel)
      expect(serialized).not.toContain(secretSentinel)
      expect(serialized).not.toContain(nativeChatIdSentinel)

      client.close()
    })

    for (const [label, chatInfo] of [
      ['mismatched chatId', { left: true, chatId: makeLong(301) }],
      ['missing chatId', { left: true }],
      ['invalid chatId', { left: true, chatId: { invalid: true } }],
    ] as const) {
      it(`does not classify CHATINFO left=true with ${label} as structurally absent`, async () => {
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo },
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        await expect(client.getChat('300')).rejects.toMatchObject({
          code: 'get_chat_failed',
          getChatFailureReason: 'transport_or_unknown',
          responseFailureKind: 'transient_or_unknown',
        })

        client.close()
      })
    }

    for (const [label, chatInfo] of [
      ['left=false', { left: false }],
      ['left missing', {}],
      ['left nonboolean', { left: 'true' }],
    ] as const) {
      it(`does not classify malformed successful CHATINFO with ${label} as structurally absent`, async () => {
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: { chatInfo },
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        await expect(client.getChat('300')).rejects.toMatchObject({
          code: 'get_chat_failed',
          getChatFailureReason: 'transport_or_unknown',
          responseFailureKind: 'transient_or_unknown',
        })

        client.close()
      })
    }

    it('classifies malformed successful CHATINFO chatInfo as transport or unknown', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { chatInfo: { chatId: makeLong(300) } },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'transport_or_unknown',
        responseFailureKind: 'transient_or_unknown',
      })

      client.close()
    })

    for (const openChatType of ['OM', 'OD'] as const) {
      it(`preserves ${openChatType} and falls back to INFOLINK when CHATINFO has no title`, async () => {
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: {
            chatInfo: {
              chatId: makeLong(300),
              type: openChatType,
              activeMembersCount: 2,
              newMessageCount: 0,
              invalidNewMessageCount: false,
              lastLogId: makeLong(77),
              lastSeenLogId: makeLong(73),
              lastChatLog: null,
              displayMembers: [
                { userId: makeLong(42), nickName: 'Alice' },
                { userId: makeLong(43), nickName: 'Bob' },
              ],
              chatMetas: [],
              li: makeLong(7777),
              pushAlert: true,
            },
          },
        })
        mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Open Group Title' }] } })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        const chat = await client.getChat('300')

        expect(chat).toEqual({
          chat_id: '300',
          type: openChatType,
          display_name: 'Alice, Bob',
          title: 'Open Group Title',
          active_members: 2,
          unread_count: 0,
          last_message: null,
        })
        expect(mockGetOpenLinkInfo).toHaveBeenCalledTimes(1)

        client.close()
      })
    }

    it('falls back to INFOLINK for a numeric open-chat code', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(300),
            type: 13,
            activeMembersCount: 2,
            newMessageCount: 0,
            invalidNewMessageCount: false,
            lastLogId: makeLong(77),
            lastSeenLogId: makeLong(73),
            lastChatLog: null,
            displayMembers: [],
            chatMetas: [],
            li: makeLong(7777),
            pushAlert: true,
          },
        },
      })
      mockGetOpenLinkInfo.mockResolvedValueOnce({ body: { ols: [{ ln: 'Numeric Open Title' }] } })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      const chat = await client.getChat('300')

      expect(chat.type).toBe(13)
      expect(chat.title).toBe('Numeric Open Title')
      expect(mockGetOpenLinkInfo).toHaveBeenCalledTimes(1)

      client.close()
    })

    for (const normalChatType of ['DirectChat', 'MultiChat', 'PlusChat', 'MemoChat'] as const) {
      it(`preserves donor-defined ${normalChatType} without contacting INFOLINK`, async () => {
        mockGetChannelInfo.mockResolvedValueOnce({
          statusCode: 0,
          body: {
            chatInfo: {
              chatId: makeLong(300),
              type: normalChatType,
              activeMembersCount: 2,
              newMessageCount: 0,
              invalidNewMessageCount: false,
              lastLogId: makeLong(1),
              lastSeenLogId: makeLong(0),
              displayMembers: [],
              chatMetas: [],
              li: makeLong(7777),
              pushAlert: true,
            },
          },
        })

        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        await expect(client.getChat('300')).resolves.toEqual({
          chat_id: '300',
          type: normalChatType,
          display_name: null,
          title: null,
          active_members: 2,
          unread_count: 0,
          last_message: null,
        })
        expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

        client.close()
      })
    }

    it('rejects an empty string CHATINFO type without contacting INFOLINK', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(300),
            type: '',
            activeMembersCount: 2,
            newMessageCount: 0,
            invalidNewMessageCount: false,
            lastLogId: makeLong(1),
            lastSeenLogId: makeLong(0),
            displayMembers: [],
            chatMetas: [],
            pushAlert: true,
          },
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      await expect(client.getChat('300')).rejects.toMatchObject({
        code: 'get_chat_failed',
        getChatFailureReason: 'transport_or_unknown',
        responseFailureKind: 'transient_or_unknown',
      })
      expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('preserves an unknown non-empty string CHATINFO type without contacting INFOLINK', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(300),
            type: 'UnknownChat',
            activeMembersCount: 2,
            newMessageCount: 0,
            invalidNewMessageCount: false,
            lastLogId: makeLong(1),
            lastSeenLogId: makeLong(0),
            displayMembers: [],
            chatMetas: [],
            pushAlert: true,
          },
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })

      await expect(client.getChat('300')).resolves.toEqual({
        chat_id: '300',
        type: 'UnknownChat',
        display_name: null,
        title: null,
        active_members: 2,
        unread_count: 0,
        last_message: null,
      })
      expect(mockGetOpenLinkInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('rejects a CHATINFO response bound to a different chat id', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(999),
            type: 11,
            activeMembersCount: 2,
            newMessageCount: 0,
            invalidNewMessageCount: false,
            lastLogId: makeLong(1),
            lastSeenLogId: makeLong(0),
            displayMembers: [],
            chatMetas: [],
            pushAlert: true,
          },
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('300')).rejects.toMatchObject({ code: 'get_chat_failed' })

      client.close()
    })

    it('rejects an invalid chat id before opening a LOCO session', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await expect(client.getChat('not-a-number')).rejects.toMatchObject({ code: 'invalid_chat_id' })
      expect(mockLogin).not.toHaveBeenCalled()
      expect(mockGetChannelInfo).not.toHaveBeenCalled()

      client.close()
    })
  })

  describe('getMessages', () => {
    it('returns a lossless forward page without discarding the oldest messages', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatLogs: Array.from({ length: 5 }, (_, index) => ({
            logId: makeLong(index + 1),
            chatId: 100,
            type: 1,
            authorId: 42,
            message: `message-${index + 1}`,
            sendAt: 1700000000 + index,
          })),
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const page = await client.getMessagePage('100', { count: 2 })

      expect(page.messages.map((message) => message.log_id)).toEqual(['1', '2'])
      expect(page.next_cursor).toBe('2')
      expect(page.complete).toBe(false)

      client.close()
    })

    it('returns a complete forward page when the protocol page is exhausted', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatLogs: [
            { logId: makeLong(11), chatId: 100, type: 1, authorId: 42, message: 'eleven', sendAt: 11 },
            { logId: makeLong(10), chatId: 100, type: 1, authorId: 42, message: 'ten', sendAt: 10 },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const page = await client.getMessagePage('100', { from: '9', count: 10 })

      expect(page.messages.map((message) => message.log_id)).toEqual(['10', '11'])
      expect(page.next_cursor).toBe('11')
      expect(page.complete).toBe(true)

      client.close()
    })

    it('continues exclusively after the supplied cursor when the server repeats it', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          chatLogs: [
            { logId: makeLong(2), chatId: 100, type: 1, authorId: 42, message: 'repeat', sendAt: 2 },
            { logId: makeLong(3), chatId: 100, type: 1, authorId: 42, message: 'three', sendAt: 3 },
            { logId: makeLong(4), chatId: 100, type: 1, authorId: 42, message: 'four', sendAt: 4 },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const page = await client.getMessagePage('100', { from: '2', count: 10 })

      expect(page.messages.map((message) => message.log_id)).toEqual(['3', '4'])
      expect(page.next_cursor).toBe('4')
      expect(page.complete).toBe(true)

      client.close()
    })

    it('does not report completion when the protocol makes no cursor progress', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: 0, chatLogs: [], eof: false },
      })
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(100),
            type: 11,
            activeMembersCount: 2,
            newMessageCount: 0,
            invalidNewMessageCount: false,
            lastLogId: makeLong(999),
            lastSeenLogId: makeLong(0),
            displayMembers: [],
            chatMetas: [],
            pushAlert: true,
          },
        },
      })
      mockSyncMessages.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: 0, chatLogs: [], isOK: false },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const page = await client.getMessagePage('100', { from: '9', count: 10 })

      expect(page).toEqual({ messages: [], next_cursor: null, complete: false })

      client.close()
    })

    it('uses read-only CHATINFO to paginate a late room missing from the login snapshot', async () => {
      mockLogin.mockResolvedValueOnce({ ...structuredClone(DEFAULT_LOGIN_RESULT), chatDatas: [] })
      mockGetChatLogs.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: 0, chatLogs: [], eof: true },
      })
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: makeLong(300),
            type: 11,
            activeMembersCount: 2,
            newMessageCount: 1,
            invalidNewMessageCount: false,
            lastLogId: makeLong(12),
            lastSeenLogId: makeLong(0),
            displayMembers: [],
            chatMetas: [],
            pushAlert: true,
          },
        },
      })
      mockSyncMessages.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          status: 0,
          isOK: true,
          chatLogs: [{ logId: makeLong(12), chatId: 300, type: 1, authorId: 42, message: 'late', sendAt: 12 }],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const page = await client.getMessagePage('300', { from: '11', count: 10 })

      expect(page.messages.map((message) => message.log_id)).toEqual(['12'])
      expect(page.next_cursor).toBe('12')
      expect(page.complete).toBe(true)
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages.mock.calls[0]?.[2]?.toString()).toBe('11')
      expect(mockSyncMessages.mock.calls[0]?.[3]?.toString()).toBe('12')

      client.close()
    })

    it('falls back to SYNCMSG when MCHATLOGS succeeds with an empty result', async () => {
      const loginResult = structuredClone(DEFAULT_LOGIN_RESULT)
      loginResult.chatDatas[0]!.ll = makeLong(10)
      mockLogin.mockResolvedValueOnce(loginResult)
      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: [], eof: true },
      })
      mockSyncMessages.mockResolvedValueOnce({
        body: {
          status: 0,
          isOK: true,
          chatLogs: [
            { logId: makeLong(10), chatId: 100, type: 1, authorId: 42, message: 'fallback', sendAt: 1700000001 },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages).toHaveLength(1)
      expect(messages[0]?.message).toBe('fallback')
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages).toHaveBeenCalledTimes(1)
      expect(mockSyncMessages.mock.calls[0]?.[3]?.toString()).toBe('10')

      client.close()
    })

    it('does not enter or sync a room when the MCHATLOGS cursor is already current', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: [], eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100', { from: '999' })

      expect(messages).toEqual([])
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages).not.toHaveBeenCalled()

      client.close()
    })

    it('uses SYNCMSG without entering the room when the chat-list watermark is ahead of the cursor', async () => {
      const loginResult = structuredClone(DEFAULT_LOGIN_RESULT)
      loginResult.chatDatas[0]!.ll = makeLong(10)
      mockLogin.mockResolvedValueOnce(loginResult)
      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: [], eof: true },
      })
      mockSyncMessages.mockResolvedValueOnce({
        body: {
          status: 0,
          isOK: true,
          chatLogs: [
            { logId: makeLong(10), chatId: 100, type: 1, authorId: 42, message: 'incremental', sendAt: 1700000001 },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100', { from: '9' })

      expect(messages).toHaveLength(1)
      expect(messages[0]?.message).toBe('incremental')
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages.mock.calls[0]?.[2]?.toString()).toBe('9')
      expect(mockSyncMessages.mock.calls[0]?.[3]?.toString()).toBe('10')

      client.close()
    })

    it('uses the last-message log ID when the primary chat-list watermark is missing', async () => {
      const loginResult = structuredClone(DEFAULT_LOGIN_RESULT)
      const chat = loginResult.chatDatas[0]! as Record<string, unknown>
      delete chat.ll
      chat.l = { logId: makeLong(12) }
      mockLogin.mockResolvedValueOnce(loginResult)
      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: [], eof: true },
      })
      mockSyncMessages.mockResolvedValueOnce({
        body: {
          status: 0,
          isOK: true,
          chatLogs: [
            { logId: makeLong(12), chatId: 100, type: 1, authorId: 42, message: 'last-log', sendAt: 1700000001 },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100', { from: '11' })

      expect(messages).toHaveLength(1)
      expect(messages[0]?.message).toBe('last-log')
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages.mock.calls[0]?.[2]?.toString()).toBe('11')
      expect(mockSyncMessages.mock.calls[0]?.[3]?.toString()).toBe('12')

      client.close()
    })

    it('returns empty without entering the room when no chat-list watermark is available', async () => {
      mockLogin.mockResolvedValueOnce({ ...structuredClone(DEFAULT_LOGIN_RESULT), chatDatas: [] })
      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: [], eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages).toEqual([])
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockSyncMessages).not.toHaveBeenCalled()

      client.close()
    })

    it('returns formatted messages', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            { logId: makeLong(10), chatId: 100, type: 1, authorId: 42, message: 'hello', sendAt: 1700000001 },
            { logId: makeLong(11), chatId: 100, type: 1, authorId: 43, message: 'world', sendAt: 1700000002 },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages).toHaveLength(2)
      expect(messages[0]).toEqual({
        log_id: '10',
        type: 1,
        author_id: 42,
        author_name: null,
        message: 'hello',
        attachment: null,
        sent_at: 1700000001,
      })
      expect(messages[1]).toEqual({
        log_id: '11',
        type: 1,
        author_id: 43,
        author_name: null,
        message: 'world',
        attachment: null,
        sent_at: 1700000002,
      })

      client.close()
    })

    it('resolves author_name for known members from the chat list cache', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            { logId: makeLong(1), chatId: 100, type: 1, authorId: 1, message: 'from Alice', sendAt: 100 },
            { logId: makeLong(2), chatId: 100, type: 1, authorId: 2, message: 'from Bob', sendAt: 200 },
            { logId: makeLong(3), chatId: 100, type: 1, authorId: 99, message: 'from a stranger', sendAt: 300 },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      // Trigger login so the cache is populated from DEFAULT_LOGIN_RESULT
      await client.getChats()
      const messages = await client.getMessages('100')

      expect(messages[0].author_name).toBe('Alice')
      expect(messages[1].author_name).toBe('Bob')
      expect(messages[2].author_name).toBeNull()

      client.close()
    })

    it('respects count option', async () => {
      const logs = Array.from({ length: 50 }, (_, i) => ({
        logId: makeLong(i + 1),
        chatId: 100,
        type: 1,
        authorId: 1,
        message: `msg-${i}`,
        sendAt: 1700000000 + i,
      }))

      mockGetChatLogs.mockResolvedValueOnce({
        body: { status: 0, chatLogs: logs, eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100', { count: 5 })

      expect(messages).toHaveLength(5)
      // Should return the LAST 5 (most recent)
      expect(messages[0].message).toBe('msg-45')
      expect(messages[4].message).toBe('msg-49')

      client.close()
    })

    it('sorts messages by sent_at ascending', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            { logId: makeLong(2), chatId: 100, type: 1, authorId: 1, message: 'second', sendAt: 200 },
            { logId: makeLong(1), chatId: 100, type: 1, authorId: 1, message: 'first', sendAt: 100 },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0].message).toBe('first')
      expect(messages[1].message).toBe('second')

      client.close()
    })

    it('parses chatLog.attachment JSON for photo messages', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            {
              logId: makeLong(20),
              chatId: 100,
              type: 2,
              authorId: 42,
              message: '사진',
              sendAt: 1700000010,
              attachment: '{"k":"path/to/img.jpg","w":1320,"h":2868,"mt":"image/jpeg"}',
            },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0].attachment).toEqual({
        k: 'path/to/img.jpg',
        w: 1320,
        h: 2868,
        mt: 'image/jpeg',
      })

      client.close()
    })

    it('keeps 64-bit ids inside attachment JSON exact', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            {
              logId: makeLong(21),
              chatId: 100,
              type: 26,
              authorId: 42,
              message: 'reply',
              sendAt: 1700000011,
              attachment: '{"src_logId":3947068532267313155,"src_userId":-9110477831976617123,"src_linkId":474619593}',
            },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0].attachment).toEqual({
        src_logId: '3947068532267313155',
        src_userId: '-9110477831976617123',
        src_linkId: 474619593,
      })

      client.close()
    })

    it('exposes normalized mentions from the attachment and omits the key otherwise', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            {
              logId: makeLong(22),
              chatId: 100,
              type: 1,
              authorId: 42,
              message: '@Alice hi',
              sendAt: 1700000012,
              attachment: '{"mentions":[{"at":[1],"len":5,"user_id":7467363552057858123}]}',
            },
            {
              logId: makeLong(23),
              chatId: 100,
              type: 1,
              authorId: 42,
              message: 'plain',
              sendAt: 1700000013,
              attachment: '',
            },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0].mentions).toEqual([{ user_id: '7467363552057858123', at: [1], len: 5 }])
      expect(messages[1]).not.toHaveProperty('mentions')

      client.close()
    })

    it('exposes raw scope, thread_id and prev_id from the chat log', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            {
              logId: makeLong(30),
              prevId: makeLong(29),
              chatId: 100,
              type: 1,
              authorId: 42,
              message: 'parent',
              sendAt: 1700000030,
              scope: 1,
            },
            {
              logId: makeLong(31),
              prevId: makeLong(30),
              threadId: { high: 0x36c6cdea, low: 0xe9ea6803 | 0 },
              chatId: 100,
              type: 1,
              authorId: 43,
              message: 'thread reply',
              sendAt: 1700000031,
              scope: 3,
            },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0]).toMatchObject({ log_id: '30', scope: 1, prev_id: '29' })
      expect(messages[0]).not.toHaveProperty('thread_id')
      expect(messages[1]).toMatchObject({
        log_id: '31',
        scope: 3,
        thread_id: '3947068532267313155',
        prev_id: '30',
      })

      client.close()
    })

    it('omits thread fields when the chat log does not carry them', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [{ logId: makeLong(32), chatId: 100, type: 1, authorId: 42, message: 'plain', sendAt: 1700000032 }],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(Object.keys(messages[0]).sort()).toEqual(
        ['attachment', 'author_id', 'author_name', 'log_id', 'message', 'sent_at', 'type'].sort(),
      )

      client.close()
    })

    it('returns null attachment for malformed JSON', async () => {
      mockGetChatLogs.mockResolvedValueOnce({
        body: {
          status: 0,
          chatLogs: [
            {
              logId: makeLong(21),
              chatId: 100,
              type: 1,
              authorId: 42,
              message: 'broken',
              sendAt: 1700000011,
              attachment: 'not-json',
            },
          ],
          eof: true,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const messages = await client.getMessages('100')

      expect(messages[0].attachment).toBeNull()

      client.close()
    })
  })

  describe('sendFile', () => {
    beforeEach(() => {
      mockShipMedia.mockResolvedValue({ statusCode: 0, body: { k: 'ship-token', vh: 'media.example.com', p: 5223 } })
    })

    it('reports an accepted upload without COMPLETE as unknown and does not replay it', async () => {
      mockUploadMediaToLoco.mockResolvedValue({ completePacket: null, postStatusCode: 0, postOffset: 0 })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendFile('100', Buffer.from('data'), 'a.txt')).rejects.toMatchObject({
        code: 'delivery_unknown',
      })
      expect(mockUploadMediaToLoco).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('keeps a rejected upload POST as a failed result', async () => {
      mockUploadMediaToLoco.mockResolvedValue({ completePacket: null, postStatusCode: -500, postOffset: 0 })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(await client.sendFile('100', Buffer.from('data'), 'a.txt')).toMatchObject({
        success: false,
        status_code: -500,
      })
      client.close()
    })
  })

  describe('sendMultiPhoto', () => {
    const gif = Buffer.from('R0lGODlhAQABAAAAACwAAAAAAQABAAACAkQBADs=', 'base64')
    const photos = [{ data: gif }, { data: gif }]
    const uploaded = { completePacket: { statusCode: 0, body: { status: 0 } }, postStatusCode: 0, postOffset: 0 }

    beforeEach(() => {
      mockShipMultiMedia.mockResolvedValue({
        statusCode: 0,
        body: { kl: ['k1', 'k2'], vhl: ['media.example.com', 'media.example.com'], pl: [5223, 5223] },
      })
      mockUploadMultiMediaEntry.mockResolvedValue(uploaded)
    })

    it('forwards the album once every photo is uploaded', async () => {
      mockForwardChat.mockResolvedValue({ statusCode: 0, body: { status: 0, logId: makeLong(42) } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(await client.sendMultiPhoto('100', photos)).toMatchObject({ success: true, log_id: '42' })
      expect(mockUploadMultiMediaEntry).toHaveBeenCalledTimes(2)
      expect(mockForwardChat).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('reports a FORWARD body rejection as a failed result', async () => {
      mockForwardChat.mockResolvedValue({ statusCode: 0, body: { status: -999 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(await client.sendMultiPhoto('100', photos)).toMatchObject({ success: false, status_code: -999 })
      client.close()
    })

    it.each([
      ['returns a rejection', async () => ({ ...uploaded, postStatusCode: -500 }), -500],
      ['throws', async () => Promise.reject(new Error('connect ECONNREFUSED')), undefined],
    ])('never retries the album when an upload %s after a disconnect', async (_label, fail, serverStatus) => {
      let onClose: (() => void) | undefined
      mockOnClose.mockImplementation((handler: () => void) => {
        onClose = handler
      })
      mockUploadMultiMediaEntry.mockImplementationOnce(async () => {
        onClose?.()
        return fail()
      })
      mockForwardChat.mockResolvedValue({ statusCode: 0, body: { status: 0, logId: makeLong(42) } })
      const client = await new KakaoTalkClient({ retryUnknownDelivery: true }).login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      const error = await client.sendMultiPhoto('100', photos).catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: 'send_multi_photo_failed', serverStatus })
      expect(mockShipMultiMedia).toHaveBeenCalledTimes(1)
      expect(mockForwardChat).not.toHaveBeenCalled()
      client.close()
    })

    it.each([
      ['a rejected MPOST', { ...uploaded, postStatusCode: -500 }, -500],
      ['a closed MPOST connection', { ...uploaded, postStatusCode: -1 }, undefined],
      ['a missing COMPLETE', { ...uploaded, completePacket: null }, undefined],
      [
        'a closed COMPLETE connection',
        { ...uploaded, completePacket: { statusCode: -1, body: { error: 'connection closed' } } },
        undefined,
      ],
      ['a COMPLETE body error', { ...uploaded, completePacket: { statusCode: 0, body: { status: -500 } } }, -500],
    ])('does not forward the album after %s', async (_label, failed, serverStatus) => {
      mockUploadMultiMediaEntry.mockResolvedValueOnce(uploaded).mockResolvedValueOnce(failed)
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const error = await client.sendMultiPhoto('100', photos).catch((cause: unknown) => cause)
      expect(error).toMatchObject({ code: 'send_multi_photo_failed', serverStatus })
      expect(mockForwardChat).not.toHaveBeenCalled()
      client.close()
    })

    describe('with directAlbumUpload', () => {
      const originalFetch = globalThis.fetch
      const login = () =>
        new KakaoTalkClient({ directAlbumUpload: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
      const sized = [{ data: gif }, { data: Buffer.concat([gif, Buffer.alloc(1)]) }]
      const [first, second] = sized.map((p) => p.data.byteLength)

      beforeEach(() => {
        globalThis.fetch = (async (url: string, init: RequestInit) => {
          if (!url.endsWith('/prepare')) return new Response()
          const n = JSON.parse(init.body as string).size
          return Response.json({
            url: 'https://storage.example.com/upload',
            resource: `r${n}`,
            resourceType: 'vk',
            uploadKey: `h${n}`,
          })
        }) as unknown as typeof fetch
      })

      afterEach(() => {
        globalThis.fetch = originalFetch
      })

      it('sends the uploaded photos in order with WRITEMEDIA instead of FORWARD', async () => {
        mockSendPhotos.mockResolvedValue({ statusCode: 0, body: { status: 0, logId: makeLong(42) } })
        const client = await login()
        expect(await client.sendMultiPhoto('100', sized)).toMatchObject({ success: true, log_id: '42' })
        expect(mockSendPhotos).toHaveBeenCalledWith(Long.fromNumber(100), [
          { resource: `r${first}`, resourceType: 'vk', hfac: `h${first}`, width: 1, height: 1 },
          { resource: `r${second}`, resourceType: 'vk', hfac: `h${second}`, width: 1, height: 1 },
        ])
        expect(mockShipMultiMedia).not.toHaveBeenCalled()
        expect(mockForwardChat).not.toHaveBeenCalled()
        client.close()
      })

      it('sends nothing when an upload fails', async () => {
        globalThis.fetch = (async () => new Response(null, { status: 403 })) as unknown as typeof fetch
        const client = await login()
        await expect(client.sendMultiPhoto('100', photos)).rejects.toMatchObject({ code: 'send_multi_photo_failed' })
        expect(mockSendPhotos).not.toHaveBeenCalled()
        client.close()
      })

      it('never retries the album when an upload fails after a disconnect', async () => {
        let onClose: (() => void) | undefined
        mockOnClose.mockImplementation((handler: () => void) => {
          onClose = handler
        })
        const uploadFetch = globalThis.fetch
        globalThis.fetch = (async () => {
          onClose?.()
          globalThis.fetch = uploadFetch
          return new Response(null, { status: 403 })
        }) as unknown as typeof fetch
        const client = await new KakaoTalkClient({ directAlbumUpload: true, retryUnknownDelivery: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        await expect(client.sendMultiPhoto('100', sized)).rejects.toMatchObject({ code: 'send_multi_photo_failed' })
        expect(mockSendPhotos).not.toHaveBeenCalled()
        client.close()
      })

      it('does not repeat the uploads when the session closed before WRITEMEDIA was written', async () => {
        let onClose: (() => void) | undefined
        mockOnClose.mockImplementation((handler: () => void) => {
          onClose = handler
        })
        mockSendPhotos.mockImplementationOnce(async () => {
          onClose?.()
          throw new LocoNotConnectedError()
        })
        mockSendPhotos.mockResolvedValue({ statusCode: 0, body: { status: 0, logId: makeLong(42) } })
        const client = await new KakaoTalkClient({ directAlbumUpload: true, retryUnknownDelivery: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        await expect(client.sendMultiPhoto('100', sized)).rejects.toMatchObject({ code: 'send_multi_photo_failed' })
        expect(mockSendPhotos).toHaveBeenCalledTimes(1)
        client.close()
      })

      it('keeps a hook denial after a disconnect instead of retrying the album', async () => {
        let onClose: (() => void) | undefined
        mockOnClose.mockImplementation((handler: () => void) => {
          onClose = handler
        })
        mockSendPhotos.mockImplementationOnce(async () => {
          onClose?.()
          throw new hooks.PreSendDeniedError('denied')
        })
        mockSendPhotos.mockResolvedValue({ statusCode: 0, body: { status: 0, logId: makeLong(42) } })
        const client = await new KakaoTalkClient({ directAlbumUpload: true, retryUnknownDelivery: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        await expect(client.sendMultiPhoto('100', sized)).rejects.toMatchObject({ code: 'PRE_SEND_DENIED' })
        expect(mockSendPhotos).toHaveBeenCalledTimes(1)
        client.close()
      })

      it('reports an unacknowledged WRITEMEDIA as unknown delivery', async () => {
        mockSendPhotos.mockRejectedValue(new LocoPacketTimeoutError('WRITEMEDIA', true))
        const client = await login()
        await expect(client.sendMultiPhoto('100', photos)).rejects.toMatchObject({ code: 'delivery_unknown' })
        client.close()
      })
    })
  })

  describe('sendMessage', () => {
    it('passes explicit WRITE options without dropping reply or mention payloads', async () => {
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(42) } })
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(43) } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.sendMessage('100', 'hello', { silence: true, noSeen: true })
      expect(mockSendMessage).toHaveBeenCalledWith(Long.fromNumber(100), 'hello', undefined, {
        silence: true,
        noSeen: true,
      })
      await client.sendMessage('100', 'reply', {
        silence: true,
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })
      expect(mockSendReply.mock.calls[0]?.[2]).toMatchObject({ src_logId: '42', src_message: 'original', mentions: [] })
      expect(mockSendReply.mock.calls[0]?.[3]).toEqual({ silence: true, noSeen: undefined })
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(44) } })
      await client.sendMessage('100', 'hello @Bob', {
        silence: true,
        mentions: [{ user_id: '7', name: 'Bob' }],
      })
      expect(mockSendMessage.mock.calls.at(-1)?.[2]).toEqual([{ at: [1], len: 3, user_id: '7' }])
      client.close()
    })

    it('reports a body rejection even when the packet and log id look successful', async () => {
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { status: -203, logId: makeLong(42) } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(await client.sendMessage('100', 'hello')).toMatchObject({ success: false, status_code: -203 })
      client.close()
    })

    it('does not replay a send after losing the session and cleans up the old session', async () => {
      let onClose: (() => void) | undefined
      mockOnClose.mockImplementation((handler: () => void) => {
        onClose = handler
      })
      mockSendMessage.mockImplementationOnce(() => {
        onClose?.()
        return Promise.resolve({
          packetId: 0,
          statusCode: -1,
          method: '',
          bodyType: 0,
          body: { error: 'connection closed' },
        })
      })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'delivery_unknown' })
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      expect(mockLogin).toHaveBeenCalledTimes(1)
      expect(mockClose).toHaveBeenCalled()
      client.close()
    })

    it('reports synthetic close as unknown even before the session close callback', async () => {
      mockSendMessage.mockResolvedValueOnce({
        packetId: 0,
        statusCode: -1,
        method: '',
        bodyType: 0,
        body: { error: 'connection closed' },
      })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'delivery_unknown' })
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      expect(mockLogin).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('reports a written but unacknowledged WRITE as unknown without replaying it', async () => {
      mockSendMessage.mockRejectedValueOnce(new LocoPacketTimeoutError('WRITE', true))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'delivery_unknown' })
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('retries an unacknowledged WRITE once with explicit opt-in', async () => {
      mockSendMessage.mockRejectedValueOnce(new LocoPacketTimeoutError('WRITE', true))
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(42) } })
      const client = await new KakaoTalkClient({ retryUnknownDelivery: true }).login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      expect(await client.sendMessage('100', 'hello')).toMatchObject({ success: true })
      expect(mockSendMessage).toHaveBeenCalledTimes(2)
      expect(mockLogin).toHaveBeenCalledTimes(1)
      client.close()
    })

    for (const reconnect of [false, true]) {
      it(`reports unknown delivery when the opted-in retry also times out (reconnect=${reconnect})`, async () => {
        let onClose: (() => void) | undefined
        mockOnClose.mockImplementation((handler: () => void) => {
          onClose = handler
        })
        mockSendMessage.mockImplementationOnce(async () => {
          if (reconnect) onClose?.()
          throw new LocoPacketTimeoutError('WRITE', true)
        })
        mockSendMessage.mockRejectedValueOnce(new LocoPacketTimeoutError('WRITE', true))
        const client = await new KakaoTalkClient({ retryUnknownDelivery: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'delivery_unknown' })
        expect(mockSendMessage).toHaveBeenCalledTimes(2)
        expect(mockLogin).toHaveBeenCalledTimes(reconnect ? 2 : 1)
        client.close()
      })
    }

    it('keeps a timeout before the WRITE was written as a plain send failure', async () => {
      mockSendMessage.mockRejectedValueOnce(new LocoPacketTimeoutError('WRITE', false))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'send_message_failed' })
      client.close()
    })

    for (const disconnect of [false, true]) {
      it(`retries an uncertain send once only with explicit opt-in (disconnect=${disconnect})`, async () => {
        let onClose: (() => void) | undefined
        mockOnClose.mockImplementation((handler: () => void) => {
          onClose = handler
        })
        mockSendMessage.mockImplementationOnce(async () => {
          if (disconnect) onClose?.()
          return { packetId: 0, statusCode: -1, method: '', bodyType: 0, body: { error: 'connection closed' } }
        })
        mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(42) } })
        const client = await new KakaoTalkClient({ retryUnknownDelivery: true }).login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })
        expect(await client.sendMessage('100', 'hello')).toMatchObject({ success: true })
        expect(mockSendMessage).toHaveBeenCalledTimes(2)
        expect(mockLogin).toHaveBeenCalledTimes(disconnect ? 2 : 1)
        client.close()
      })
    }

    it('caps opted-in retries and does not retry provider rejections', async () => {
      mockSendMessage.mockResolvedValue({
        packetId: 0,
        statusCode: -1,
        method: '',
        bodyType: 0,
        body: { error: 'connection closed' },
      })
      const client = await new KakaoTalkClient({ retryUnknownDelivery: true }).login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.sendMessage('100', 'hello')).rejects.toMatchObject({ code: 'delivery_unknown' })
      expect(mockSendMessage).toHaveBeenCalledTimes(2)
      mockSendMessage.mockClear()
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { status: -203 } })
      expect(await client.sendMessage('100', 'hello')).toMatchObject({ success: false, status_code: -203 })
      expect(mockSendMessage).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('passes visibility, thread and raw-extra options through the SDK', async () => {
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(42) } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const options = { scope: 3 as const, threadId: '9007199254740993', extra: '{"custom":1}' }
      await client.sendMessage('100', 'hello', options)
      expect(mockSendMessage).toHaveBeenCalledWith(Long.fromNumber(100), 'hello', undefined, options)
      client.close()
    })

    it('returns send result on success', async () => {
      mockSendMessage.mockResolvedValueOnce({
        statusCode: 0,
        body: { logId: makeLong(42), sendAt: 1700000099 },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const result = await client.sendMessage('100', 'hello')

      expect(result).toEqual({
        success: true,
        status_code: 0,
        chat_id: '100',
        log_id: '42',
        sent_at: 1700000099,
      })

      client.close()
    })

    it('reports failure when statusCode is non-zero', async () => {
      mockSendMessage.mockResolvedValueOnce({
        statusCode: -500,
        body: { logId: makeLong(0), sendAt: 0 },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const result = await client.sendMessage('100', 'hello')

      expect(result.success).toBe(false)
      expect(result.status_code).toBe(-500)

      client.close()
    })

    it('reports failure for a zero log id even when WRITE acknowledges success', async () => {
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(0), sendAt: 0 } })
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: Long.ZERO, sendAt: 0 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const message = await client.sendMessage('100', 'hello')
      const reply = await client.sendMessage('100', 'reply', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })

      expect(message).toMatchObject({ success: false, status_code: 0, log_id: '0' })
      expect(reply).toMatchObject({ success: false, status_code: 0, log_id: '0' })
      client.close()
    })

    it('wraps transport errors as KakaoTalkError', async () => {
      mockSendMessage.mockRejectedValue(new Error('Socket closed'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.sendMessage('100', 'hello')).rejects.toThrow(KakaoTalkError)

      mockSendMessage.mockRejectedValue(new Error('Socket closed'))
      try {
        await client.sendMessage('100', 'hello')
      } catch (e) {
        expect((e as KakaoTalkError).code).toBe('send_message_failed')
      }

      client.close()
    })

    it('routes to sendReply with a built reply extra when replyTo is given', async () => {
      // given
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(50), sendAt: 1700000100 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      const result = await client.sendMessage('100', 'replying', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })

      // then
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockSendReply).toHaveBeenCalledTimes(1)
      const [, text, extra] = mockSendReply.mock.calls[0] as [unknown, string, Record<string, unknown>]
      expect(text).toBe('replying')
      expect(extra).toEqual({
        attach_only: false,
        attach_type: 1,
        src_logId: '42',
        src_userId: '7',
        src_message: 'original',
        src_type: 1,
        src_mentions: [],
        mentions: [],
      })
      expect(result).toEqual({
        success: true,
        status_code: 0,
        chat_id: '100',
        log_id: '50',
        sent_at: 1700000100,
      })

      client.close()
    })

    it('passes resolved mentions to a type-1 WRITE', async () => {
      // given
      mockSendMessage.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(60), sendAt: 1700000101 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      const result = await client.sendMessage('100', '@Alice hi', {
        mentions: [{ user_id: '7467363552057858123', name: 'Alice' }],
      })

      // then
      expect(mockSendReply).not.toHaveBeenCalled()
      const [, text, mentions] = mockSendMessage.mock.calls[0] as unknown as [unknown, string, unknown]
      expect(text).toBe('@Alice hi')
      expect(mentions).toEqual([{ user_id: '7467363552057858123', at: [1], len: 5 }])
      expect(result.success).toBe(true)

      client.close()
    })

    it('adds mentions to the reply extra when combined with replyTo', async () => {
      // given
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(61), sendAt: 1700000102 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      await client.sendMessage('100', '@Bob agreed', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
        mentions: [{ user_id: '7', name: 'Bob' }],
      })

      // then
      expect(mockSendMessage).not.toHaveBeenCalled()
      const [, , extra] = mockSendReply.mock.calls[0] as [unknown, string, Record<string, unknown>]
      expect(extra.src_mentions).toEqual([])
      expect(extra.mentions).toEqual([{ user_id: '7', at: [1], len: 3 }])

      client.close()
    })

    it('rejects with invalid_mention before sending when @name is missing from the text', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const error = await client
        .sendMessage('100', 'hello Alice', { mentions: [{ user_id: '1', name: 'Alice' }] })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect((error as KakaoTalkError).code).toBe('invalid_mention')
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(mockSendReply).not.toHaveBeenCalled()

      client.close()
    })

    it('includes the target open chat link id in reply metadata without losing precision', async () => {
      const linkId = Long.fromString('9007199254740993')
      mockLogin.mockResolvedValueOnce({
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [{ c: 300, t: 'OM', li: linkId }],
      })
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(53), sendAt: 1700000103 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const result = await client.sendMessage('300', 'reply', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })

      expect(mockSendReply).toHaveBeenCalledWith(Long.fromString('300'), 'reply', {
        attach_only: false,
        attach_type: 1,
        src_logId: '42',
        src_userId: '7',
        src_message: 'original',
        src_type: 1,
        src_mentions: [],
        mentions: [],
        src_linkId: linkId.toString(),
      })
      expect(mockSendMessage).not.toHaveBeenCalled()
      expect(result.success).toBe(true)
      client.close()
    })

    it('includes a safe numeric open chat link id as decoded from a LOCO packet', async () => {
      // given: BSON decoding with promoteValues turns a safe int64 li into a plain number
      const decoded = BSON.deserialize(
        BSON.serialize({ chatDatas: [{ c: Long.fromNumber(300), t: 'OM', li: Long.fromNumber(474619593) }] }),
        { promoteValues: true },
      )
      expect(decoded.chatDatas[0].li).toBe(474619593)
      mockLogin.mockResolvedValueOnce({ ...DEFAULT_LOGIN_RESULT, chatDatas: decoded.chatDatas })
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(54), sendAt: 1700000104 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      await client.sendMessage('300', 'reply', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })

      // then
      expect(mockSendReply.mock.calls[0]?.[2]).toMatchObject({ src_linkId: '474619593' })
      expect(mockGetChannelInfo).not.toHaveBeenCalled()
      client.close()
    })

    it('omits src_linkId for regular chats without asking CHATINFO', async () => {
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(55), sendAt: 1700000105 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendMessage('100', 'reply', {
        replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1 },
      })

      expect(mockSendReply.mock.calls[0]?.[2]).not.toHaveProperty('src_linkId')
      expect(mockGetChannelInfo).not.toHaveBeenCalled()
      client.close()
    })

    describe('open chat absent from the LOGINLIST snapshot', () => {
      const replyTo = { log_id: '42', author_id: 7, message: 'original', type: 1 }
      const openChatInfo = {
        statusCode: 0,
        body: {
          chatInfo: {
            chatId: 300,
            type: 'OM',
            activeMembersCount: 2,
            newMessageCount: 0,
            lastLogId: makeLong(9),
            li: 474619593,
          },
        },
      }

      it.each([
        ['an empty snapshot', []],
        ['a partial snapshot', DEFAULT_LOGIN_RESULT.chatDatas],
      ])('resolves the link id through read-only CHATINFO with %s', async (_label, chatDatas) => {
        mockLogin.mockResolvedValueOnce({ ...DEFAULT_LOGIN_RESULT, chatDatas })
        mockGetChannelInfo.mockResolvedValueOnce(openChatInfo)
        mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(56), sendAt: 1700000106 } })
        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        const result = await client.sendMessage('300', 'reply', { replyTo })

        expect(mockGetChannelInfo).toHaveBeenCalledWith(Long.fromString('300'))
        expect(mockSendReply.mock.calls[0]?.[2]).toMatchObject({ src_linkId: '474619593' })
        expect(result.success).toBe(true)
        client.close()
      })

      it('resolves the link id after the room was discovered through getChats', async () => {
        mockLogin.mockResolvedValueOnce({ ...DEFAULT_LOGIN_RESULT, chatDatas: [], eof: true })
        mockGetChatList.mockResolvedValueOnce({
          statusCode: 0,
          body: { status: 0, chatDatas: [{ c: 300, t: 'OM', a: 2, n: 0, li: 474619593 }], eof: true },
        })
        mockGetChannelInfo.mockResolvedValue(openChatInfo)
        mockGetOpenLinkInfo.mockResolvedValue({ statusCode: 0, body: { ols: [] } })
        mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(57), sendAt: 1700000107 } })
        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        const chats = await client.getChats()
        await client.sendMessage('300', 'reply', { replyTo })

        expect(chats.map((chat) => chat.chat_id)).toContain('300')
        expect(mockSendReply.mock.calls[0]?.[2]).toMatchObject({ src_linkId: '474619593' })
        client.close()
      })

      it('uses a caller-supplied link_id exactly and skips CHATINFO', async () => {
        mockLogin.mockResolvedValueOnce({ ...DEFAULT_LOGIN_RESULT, chatDatas: [] })
        mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(58), sendAt: 1700000108 } })
        const client = await new KakaoTalkClient().login({
          oauthToken: 'token',
          userId: 'user1',
          deviceUuid: 'device1',
        })

        const result = await client.sendMessage('300', 'reply', {
          replyTo: { ...replyTo, link_id: '9007199254740993' },
        })

        expect(mockGetChannelInfo).not.toHaveBeenCalled()
        expect(mockSendReply.mock.calls[0]?.[2]).toMatchObject({ src_linkId: '9007199254740993' })
        expect(result.success).toBe(true)
        client.close()
      })
    })

    it('rejects an invalid reply link_id before sending', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const error = await client
        .sendMessage('300', 'reply', {
          replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1, link_id: 'not-a-number' },
        })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect((error as KakaoTalkError).code).toBe('invalid_link_id')
      expect(mockSendReply).not.toHaveBeenCalled()
      client.close()
    })

    it.each([
      ['an empty string', ''],
      ['zero', '0'],
      ['a negative id', '-5'],
      ['an id above the signed 64-bit range', '18446744073709551617'],
    ])('rejects a reply link_id that is %s without CHATINFO or WRITE', async (_label, linkId) => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const error = await client
        .sendMessage('300', 'reply', {
          replyTo: { log_id: '42', author_id: 7, message: 'original', type: 1, link_id: linkId },
        })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(KakaoTalkError)
      expect((error as KakaoTalkError).code).toBe('invalid_link_id')
      expect(mockGetChannelInfo).not.toHaveBeenCalled()
      expect(mockSendReply).not.toHaveBeenCalled()
      client.close()
    })

    it('mirrors the source message type into attach_type/src_type', async () => {
      // given
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(51), sendAt: 1700000101 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when — replying to a photo (type 2)
      await client.sendMessage('100', 'nice pic', {
        replyTo: { log_id: '99', author_id: 3, message: 'photo', type: 2 },
      })

      // then
      const [, , extra] = mockSendReply.mock.calls[0] as [unknown, string, Record<string, unknown>]
      expect(extra.attach_type).toBe(2)
      expect(extra.src_type).toBe(2)

      client.close()
    })

    it('keeps 64-bit reply ids exact, including a Long open-chat author id', async () => {
      // given — real log ids and open-profile user ids exceed Number.MAX_SAFE_INTEGER
      mockSendReply.mockResolvedValueOnce({ statusCode: 0, body: { logId: makeLong(52), sendAt: 1700000102 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const openChatAuthor = Long.fromString('7467363552057858123') as unknown as number

      // when
      await client.sendMessage('100', 'reply', {
        replyTo: { log_id: '3947068532267313155', author_id: openChatAuthor, message: 'q', type: 1 },
      })

      // then
      const [, , extra] = mockSendReply.mock.calls[0] as [unknown, string, Record<string, unknown>]
      expect(extra.src_logId).toBe('3947068532267313155')
      expect(extra.src_userId).toBe('7467363552057858123')

      client.close()
    })

    it('rejects a reply target whose author id already lost precision', async () => {
      // given
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      await expect(
        client.sendMessage('100', 'reply', {
          replyTo: { log_id: '1', author_id: Number('7467363552057858123'), message: 'q', type: 1 },
        }),
      ).rejects.toThrow()
      expect(mockSendReply).not.toHaveBeenCalled()

      client.close()
    })
  })

  describe('markRead', () => {
    it('calls session.markRead with parsed chatId/watermark and no linkId for normal chat', async () => {
      // given
      mockMarkRead.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      const result = await client.markRead('100', '42')

      // then
      expect(mockMarkRead).toHaveBeenCalledTimes(1)
      const [chatIdArg, watermarkArg, linkIdArg] = mockMarkRead.mock.calls[0] as [
        { toString(): string },
        { toString(): string },
        unknown,
      ]
      expect(chatIdArg.toString()).toBe('100')
      expect(watermarkArg.toString()).toBe('42')
      expect(linkIdArg).toBeUndefined()
      expect(result).toEqual({ success: true, status_code: 0, chat_id: '100', watermark: '42' })

      client.close()
    })

    it('forwards linkId when caller passes it (open chat)', async () => {
      // given
      mockMarkRead.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      await client.markRead('200', '999', { linkId: '77777' })

      // then
      const [, , linkIdArg] = mockMarkRead.mock.calls[0] as [unknown, unknown, { toString(): string }]
      expect(linkIdArg).toBeDefined()
      expect(linkIdArg.toString()).toBe('77777')

      client.close()
    })

    it('reports success when body.status is absent (treated as 0)', async () => {
      // given
      mockMarkRead.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      const result = await client.markRead('100', '42')

      // then
      expect(result).toEqual({ success: true, status_code: 0, chat_id: '100', watermark: '42' })

      client.close()
    })

    it('reports failure from body.status (not transport statusCode) - the open-chat-missing-link case', async () => {
      // given
      mockMarkRead.mockResolvedValueOnce({ statusCode: 0, body: { status: -500 } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when
      const result = await client.markRead('100', '42')

      // then
      expect(result).toEqual({ success: false, status_code: -500, chat_id: '100', watermark: '42' })

      client.close()
    })

    it('throws (so executeWithReconnect retries) on transport-level statusCode != 0', async () => {
      // given - simulates LocoConnection.handleClose synthetic packet
      mockMarkRead.mockRejectedValue(new Error('NOTIREAD failed: statusCode=-1'))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('100', '42')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('mark_read_failed')
      }

      client.close()
    })

    it('treats synthetic disconnect packet (statusCode: -1) as transport failure (throws)', async () => {
      // given
      mockMarkRead.mockResolvedValueOnce({ statusCode: -1, body: { error: 'connection closed' } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('100', '42')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('mark_read_failed')
      }

      client.close()
    })

    it('throws KakaoTalkError(invalid_chat_id) for non-numeric chatId', async () => {
      // given
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('not-a-number', '42')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_chat_id')
      }

      client.close()
    })

    it('throws KakaoTalkError(invalid_log_id) for non-numeric logId', async () => {
      // given
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('100', 'not-a-number')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_log_id')
      }

      client.close()
    })

    it('throws KakaoTalkError(invalid_link_id) for non-numeric linkId', async () => {
      // given
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('100', '42', { linkId: 'not-a-number' })
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_link_id')
      }

      client.close()
    })

    it('wraps transport errors as KakaoTalkError(mark_read_failed)', async () => {
      // given
      mockMarkRead.mockRejectedValue(new Error('Socket closed'))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // when / then
      try {
        await client.markRead('100', '42')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('mark_read_failed')
      }

      client.close()
    })
  })

  describe('leaveChat', () => {
    it('calls session.leaveChat with parsed chatId and returns success', async () => {
      mockLeaveChat.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const result = await client.leaveChat('100')

      expect(result).toEqual({ success: true, status_code: 0, chat_id: '100' })
      expect(mockLeaveChat).toHaveBeenCalledWith(expect.objectContaining({ low: 100, high: 0 }))

      client.close()
    })

    it('treats synthetic disconnect packet (statusCode: -1) as transport failure (throws)', async () => {
      mockLeaveChat.mockResolvedValueOnce({ statusCode: -1, body: { error: 'connection closed' } })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.leaveChat('100')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('leave_chat_failed')
      }

      client.close()
    })

    it('evicts the departed chat from getChats cache', async () => {
      mockLeaveChat.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const before = await client.getChats()
      expect(before).toHaveLength(2)

      await client.leaveChat('100')

      const after = await client.getChats()
      expect(after).toHaveLength(1)
      expect(after[0].chat_id).toBe('200')

      client.close()
    })

    it('reconnects and retries leaveChat after silent disconnect (full executeWithReconnect path)', async () => {
      const closeHandlers: Array<() => void> = []
      mockOnClose.mockImplementation((handler: () => void) => {
        closeHandlers.push(handler)
      })

      mockLeaveChat.mockImplementationOnce(() => {
        const handler = closeHandlers[0]
        if (handler) handler()
        return Promise.resolve({ statusCode: -1, body: { error: 'connection closed' } })
      })
      mockLeaveChat.mockResolvedValueOnce({ statusCode: 0, body: {} })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const result = await client.leaveChat('100')

      expect(result.success).toBe(true)
      expect(mockLeaveChat).toHaveBeenCalledTimes(2)
      expect(mockLogin).toHaveBeenCalledTimes(2)

      client.close()
    })

    it('throws KakaoTalkError(invalid_chat_id) for non-numeric chatId', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.leaveChat('not-a-number')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_chat_id')
      }

      client.close()
    })

    it('wraps transport errors as KakaoTalkError(leave_chat_failed)', async () => {
      mockLeaveChat.mockRejectedValue(new Error('Socket closed'))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.leaveChat('100')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('leave_chat_failed')
      }

      client.close()
    })
  })

  describe('open chat moderation', () => {
    const OPEN_CHAT = { c: 300, t: 'OM', k: ['Host'], i: [1], a: 2, n: 0, li: 474619593, ll: makeLong(10) }
    const openChatLogin = () => ({ ...structuredClone(DEFAULT_LOGIN_RESULT), chatDatas: [OPEN_CHAT] })
    const openChatInfo = {
      statusCode: 0,
      body: { chatInfo: { chatId: 300, type: 'OM', activeMembersCount: 2, li: 474619593 } },
    }
    const loginClient = () =>
      new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

    async function expectKakaoError(promise: Promise<unknown>, code: string): Promise<KakaoTalkError> {
      try {
        await promise
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe(code)
        return e as KakaoTalkError
      }
      throw new Error('expected to throw')
    }

    describe('kickMember', () => {
      it('sends KICKMEM with the chat id, resolved link id, and user id', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockKickMember.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
        const client = await loginClient()

        const result = await client.kickMember('300', '7467363552057858123')

        expect(result).toEqual({ success: true, status_code: 0, chat_id: '300', user_id: '7467363552057858123' })
        const [chatId, linkId, userId] = mockKickMember.mock.calls[0] as unknown as [Long, Long, Long]
        expect(chatId.toString()).toBe('300')
        expect(linkId.toString()).toBe('474619593')
        expect(userId.toString()).toBe('7467363552057858123')
        expect(mockGetChannelInfo).not.toHaveBeenCalled()
        client.close()
      })

      it('resolves the link id through CHATINFO when the room is absent from LOGINLIST', async () => {
        mockLogin.mockResolvedValueOnce({ ...structuredClone(DEFAULT_LOGIN_RESULT), chatDatas: [] })
        mockGetChannelInfo.mockResolvedValueOnce(openChatInfo)
        mockKickMember.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
        const client = await loginClient()

        const result = await client.kickMember('300', '42')

        expect(mockGetChannelInfo).toHaveBeenCalledWith(Long.fromString('300'))
        expect((mockKickMember.mock.calls[0] as unknown as Long[])[1]!.toString()).toBe('474619593')
        expect(result.success).toBe(true)
        client.close()
      })

      it('refuses regular chats with not_open_chat without sending KICKMEM', async () => {
        const client = await loginClient()

        await expectKakaoError(client.kickMember('100', '42'), 'not_open_chat')

        expect(mockKickMember).not.toHaveBeenCalled()
        client.close()
      })

      it('reports a body-level rejection (e.g. no host permission) as success: false', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockKickMember.mockResolvedValueOnce({ statusCode: 0, body: { status: -805 } })
        const client = await loginClient()

        const result = await client.kickMember('300', '42')

        expect(result).toEqual({ success: false, status_code: -805, chat_id: '300', user_id: '42' })
        client.close()
      })

      it('reports a packet-level rejection as success: false', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockKickMember.mockResolvedValueOnce({ statusCode: -500, body: {} })
        const client = await loginClient()

        const result = await client.kickMember('300', '42')

        expect(result.success).toBe(false)
        expect(result.status_code).toBe(-500)
        client.close()
      })

      it('treats the synthetic disconnect packet as a transport failure (throws)', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockKickMember.mockResolvedValueOnce({ statusCode: -1, body: { error: 'connection closed' } })
        const client = await loginClient()

        const error = await expectKakaoError(client.kickMember('300', '42'), 'kick_member_failed')

        expect(error.responseFailureKind).toBe('transient_or_unknown')
        client.close()
      })

      it('throws invalid_user_id for a non-numeric user id', async () => {
        const client = await loginClient()

        await expectKakaoError(client.kickMember('300', 'alice'), 'invalid_user_id')

        expect(mockKickMember).not.toHaveBeenCalled()
        client.close()
      })

      it('throws invalid_chat_id for a non-numeric chat id', async () => {
        const client = await loginClient()

        await expectKakaoError(client.kickMember('room', '42'), 'invalid_chat_id')
        client.close()
      })
    })

    describe('getKickList', () => {
      it('sends KLSYNC with the resolved link id and maps long field names', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockGetKickList.mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            kickMembers: [
              {
                userId: { low: 0x4b, high: 0x67a0b3c1 },
                nickName: 'Spammer',
                kickedChannelId: 300,
                kickedAt: 1700000000,
              },
            ],
          },
        })
        const client = await loginClient()

        const result = await client.getKickList('300')

        expect((mockGetKickList.mock.calls[0] as unknown as Long[])[0]!.toString()).toBe('474619593')
        expect(result).toEqual({
          success: true,
          status_code: 0,
          chat_id: '300',
          members: [
            {
              user_id: Long.fromBits(0x4b, 0x67a0b3c1).toString(),
              nickname: 'Spammer',
              chat_id: '300',
              kicked_at: 1700000000,
            },
          ],
        })
        client.close()
      })

      it('accepts the short wire keys (kid, nickname, c) and nulls missing fields', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockGetKickList.mockResolvedValueOnce({
          statusCode: 0,
          body: {
            status: 0,
            kickMembers: [{ kid: 42, nickname: 'Bob', c: 300 }, { kid: 43 }, { nickName: 'no id' }, null],
          },
        })
        const client = await loginClient()

        const result = await client.getKickList('300')

        expect(result.members).toEqual([
          { user_id: '42', nickname: 'Bob', chat_id: '300', kicked_at: null },
          { user_id: '43', nickname: null, chat_id: null, kicked_at: null },
        ])
        client.close()
      })

      it('returns an empty list when kickMembers is an empty array', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockGetKickList.mockResolvedValueOnce({ statusCode: 0, body: { status: 0, kickMembers: [] } })
        const client = await loginClient()

        const result = await client.getKickList('300')

        expect(result).toEqual({ success: true, status_code: 0, chat_id: '300', members: [] })
        client.close()
      })

      it('throws when a successful response has no kickMembers array', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockGetKickList.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
        const client = await loginClient()

        const error = await expectKakaoError(client.getKickList('300'), 'get_kick_list_failed')

        expect(error.message).toContain('kickMembers')
        client.close()
      })

      it('reports a rejection as success: false with no members', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockGetKickList.mockResolvedValueOnce({ statusCode: 0, body: { status: -805, kickMembers: [{ kid: 1 }] } })
        const client = await loginClient()

        const result = await client.getKickList('300')

        expect(result).toEqual({ success: false, status_code: -805, chat_id: '300', members: [] })
        client.close()
      })

      it('refuses regular chats with not_open_chat', async () => {
        const client = await loginClient()

        await expectKakaoError(client.getKickList('100'), 'not_open_chat')

        expect(mockGetKickList).not.toHaveBeenCalled()
        client.close()
      })
    })

    describe('unkickMember', () => {
      it('sends KLDELITEM with the resolved link id, chat id, and user id', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockDeleteKickListItem.mockResolvedValueOnce({ statusCode: 0, body: { status: 0 } })
        const client = await loginClient()

        const result = await client.unkickMember('300', '42')

        expect(result).toEqual({ success: true, status_code: 0, chat_id: '300', user_id: '42' })
        const [linkId, chatId, userId] = mockDeleteKickListItem.mock.calls[0] as unknown as [Long, Long, Long]
        expect(linkId.toString()).toBe('474619593')
        expect(chatId.toString()).toBe('300')
        expect(userId.toString()).toBe('42')
        client.close()
      })

      it('reports a rejection as success: false', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockDeleteKickListItem.mockResolvedValueOnce({ statusCode: 0, body: { status: -805 } })
        const client = await loginClient()

        const result = await client.unkickMember('300', '42')

        expect(result.success).toBe(false)
        expect(result.status_code).toBe(-805)
        client.close()
      })

      it('wraps transport errors as unkick_member_failed', async () => {
        mockLogin.mockResolvedValueOnce(openChatLogin())
        mockDeleteKickListItem.mockRejectedValue(new Error('Socket closed'))
        const client = await loginClient()

        await expectKakaoError(client.unkickMember('300', '42'), 'unkick_member_failed')
        client.close()
      })

      it('refuses regular chats with not_open_chat', async () => {
        const client = await loginClient()

        await expectKakaoError(client.unkickMember('100', '42'), 'not_open_chat')

        expect(mockDeleteKickListItem).not.toHaveBeenCalled()
        client.close()
      })
    })
  })

  describe('sendTyping', () => {
    it('forwards parsed chatId to session.sendTyping and reports success on statusCode 0', async () => {
      mockLogin.mockResolvedValue({
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [{ c: 12345, t: 'MultiChat', k: [], i: [], a: 1, n: 0, o: 1700000000, l: null }],
      })
      mockSendTyping.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const result = await client.sendTyping('12345')

      expect(mockSendTyping).toHaveBeenCalledTimes(1)
      const [chatIdArg, linkIdArg] = mockSendTyping.mock.calls[0] as [{ toString(): string }, unknown]
      expect(chatIdArg.toString()).toBe('12345')
      expect(linkIdArg).toBeUndefined()
      expect(result).toEqual({ success: true, status_code: 0, chat_id: '12345' })

      client.close()
    })

    it('passes linkId through when provided (open-chat typing)', async () => {
      mockSendTyping.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendTyping('12345', { linkId: '77777' })

      const [, linkIdArg] = mockSendTyping.mock.calls[0] as [unknown, { toString(): string }]
      expect(linkIdArg).toBeDefined()
      expect(linkIdArg.toString()).toBe('77777')

      client.close()
    })

    it('resolves the open chat link id from LOGINLIST when the caller omits it', async () => {
      mockLogin.mockResolvedValue({
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [{ c: 500, t: 'OM', li: makeLong(7777), k: [], i: [], a: 1, n: 0, o: 1700000000, l: null }],
      })
      mockSendTyping.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendTyping('500')

      const [, linkIdArg] = mockSendTyping.mock.calls[0] as [unknown, { toString(): string }]
      expect(linkIdArg.toString()).toBe('7777')
      expect(mockGetChannelInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('resolves the link id via CHATINFO once and reuses it for later pulses', async () => {
      mockGetChannelInfo.mockResolvedValue({
        statusCode: 0,
        body: { chatInfo: { chatId: 500, type: 'OM', li: 8888, chatMetas: [] } },
      })
      mockSendTyping.mockResolvedValue({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendTyping('500')
      await client.sendTyping('500')

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)
      expect(mockSendTyping).toHaveBeenCalledTimes(2)
      for (const call of mockSendTyping.mock.calls) {
        expect((call as unknown as [unknown, { toString(): string }])[1].toString()).toBe('8888')
      }

      client.close()
    })

    it('sends the pulse without a link id when CHATINFO fails for a room missing from LOGINLIST', async () => {
      mockGetChannelInfo.mockRejectedValueOnce(new Error('LOCO packet timeout: CHATINFO (15000ms)'))
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { chatInfo: { chatId: 500, type: 'OM', li: 8888, chatMetas: [] } },
      })
      mockSendTyping.mockResolvedValue({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const result = await client.sendTyping('500')

      expect(result).toEqual({ success: true, status_code: 0, chat_id: '500' })
      expect((mockSendTyping.mock.calls[0] as unknown[])[1]).toBeUndefined()

      // The failed lookup is not cached, so the next pulse retries it.
      await client.sendTyping('500')

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(2)
      expect((mockSendTyping.mock.calls[1] as unknown as [unknown, { toString(): string }])[1].toString()).toBe('8888')

      client.close()
    })

    it('ignores a CHATINFO link id when the room is a regular chat', async () => {
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { chatInfo: { chatId: 500, type: 'MultiChat', li: 8888, chatMetas: [] } },
      })
      mockSendTyping.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendTyping('500')

      expect((mockSendTyping.mock.calls[0] as unknown[])[1]).toBeUndefined()

      client.close()
    })

    it('shares one pending CHATINFO lookup between overlapping pulses', async () => {
      const chatInfo = Promise.withResolvers<unknown>()
      const lookupStarted = Promise.withResolvers<void>()
      mockGetChannelInfo.mockImplementation(() => {
        lookupStarted.resolve()
        return chatInfo.promise
      })
      mockSendTyping.mockResolvedValue({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const first = client.sendTyping('500')
      const second = client.sendTyping('500')
      // Once the first pulse is in CHATINFO, drain microtasks so the second
      // pulse (waiting on the same session) reaches the lookup too.
      await lookupStarted.promise
      await new Promise((resolve) => setImmediate(resolve))

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)
      expect(mockSendTyping).not.toHaveBeenCalled()

      chatInfo.resolve({ statusCode: 0, body: { chatInfo: { chatId: 500, type: 'OM', li: 8888, chatMetas: [] } } })
      await Promise.all([first, second])

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(1)
      expect(mockSendTyping).toHaveBeenCalledTimes(2)
      for (const call of mockSendTyping.mock.calls) {
        expect((call as unknown as [unknown, { toString(): string }])[1].toString()).toBe('8888')
      }

      client.close()
    })

    it('does not let a lookup pending across LEAVE repopulate the link id cache', async () => {
      const staleChatInfo = Promise.withResolvers<unknown>()
      const lookupStarted = Promise.withResolvers<void>()
      mockGetChannelInfo.mockImplementationOnce(() => {
        lookupStarted.resolve()
        return staleChatInfo.promise
      })
      mockGetChannelInfo.mockResolvedValueOnce({
        statusCode: 0,
        body: { chatInfo: { chatId: 500, type: 'OM', li: 9999, chatMetas: [] } },
      })
      mockLeaveChat.mockResolvedValueOnce({ statusCode: 0, body: {} })
      mockSendTyping.mockResolvedValue({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      const pulse = client.sendTyping('500')
      await lookupStarted.promise
      await client.leaveChat('500')
      staleChatInfo.resolve({ statusCode: 0, body: { chatInfo: { chatId: 500, type: 'OM', li: 8888, chatMetas: [] } } })
      await pulse

      await client.sendTyping('500')

      expect(mockGetChannelInfo).toHaveBeenCalledTimes(2)
      expect((mockSendTyping.mock.calls[1] as unknown as [unknown, { toString(): string }])[1].toString()).toBe('9999')

      client.close()
    })

    it('prefers an explicit linkId without resolving one', async () => {
      mockLogin.mockResolvedValue({
        ...DEFAULT_LOGIN_RESULT,
        chatDatas: [{ c: 500, t: 'OM', li: makeLong(7777), k: [], i: [], a: 1, n: 0, o: 1700000000, l: null }],
      })
      mockSendTyping.mockResolvedValueOnce({ statusCode: 0, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      await client.sendTyping('500', { linkId: '4242' })

      const [, linkIdArg] = mockSendTyping.mock.calls[0] as [unknown, { toString(): string }]
      expect(linkIdArg.toString()).toBe('4242')
      expect(mockGetChannelInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('throws KakaoTalkError(send_typing_failed) on transport-level failure (non-zero statusCode)', async () => {
      mockSendTyping.mockResolvedValueOnce({ statusCode: -100, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.sendTyping('100')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('send_typing_failed')
      }

      client.close()
    })

    it('throws KakaoTalkError(send_typing_failed) when the session throws (transport error)', async () => {
      mockSendTyping.mockRejectedValue(new Error('ACTION failed: statusCode=-1'))
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.sendTyping('100')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('send_typing_failed')
      }

      client.close()
    })

    it('throws KakaoTalkError(invalid_chat_id) for non-numeric chatId', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.sendTyping('not-a-number')
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_chat_id')
      }

      client.close()
    })

    it('throws KakaoTalkError(invalid_link_id) for non-numeric linkId', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      try {
        await client.sendTyping('12345', { linkId: 'not-a-number' })
        throw new Error('expected to throw')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_link_id')
      }

      client.close()
    })
  })

  describe('getReadWatermarks', () => {
    it('returns per-member watermarks from CHATONROOM', async () => {
      mockGetChatInfo.mockResolvedValue({
        statusCode: 0,
        body: { a: [makeLong(7), makeLong(9)], w: [makeLong(120), makeLong(80)] },
      })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const result = await client.getReadWatermarks('100')
      expect(result).toEqual({
        chat_id: '100',
        watermarks: [
          { user_id: '7', watermark: '120' },
          { user_id: '9', watermark: '80' },
        ],
      })
      // The one deliberate room entry; the afterEach guard forbids any other.
      expect(mockGetChatInfo).toHaveBeenCalledTimes(1)
      mockGetChatInfo.mockClear()
      client.close()
    })

    it('wraps a rejected CHATONROOM as get_read_watermarks_failed', async () => {
      mockGetChatInfo.mockResolvedValue({ statusCode: -805, body: {} })
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const error = await client.getReadWatermarks('100').catch((e: unknown) => e)
      expect(error).toBeInstanceOf(KakaoTalkError)
      expect((error as KakaoTalkError).code).toBe('get_read_watermarks_failed')
      mockGetChatInfo.mockClear()
      client.close()
    })
  })

  describe('getMembers / getMembersByIds', () => {
    it('returns formatted members from GETMEM with normalized fields', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(2)).mockResolvedValueOnce(memberChannelInfo(2))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            {
              userId: makeLong(42),
              nickName: 'Alice',
              type: 100,
              profileImageUrl: 'https://kakao.com/p/alice.jpg',
              fullProfileImageUrl: 'https://kakao.com/p/alice-full.jpg',
              originalProfileImageUrl: 'https://kakao.com/p/alice-orig.jpg',
              statusMessage: 'hi',
              countryIso: 'KR',
            },
            {
              userId: makeLong(43),
              nickName: 'Bob',
              type: 1000,
              pi: 'https://kakao.com/p/bob.jpg',
              fpi: 'https://kakao.com/p/bob-full.jpg',
              opi: 'https://kakao.com/p/bob-orig.jpg',
              opt: 12345,
              pli: makeLong(99),
              mt: 4,
            },
          ],
          token: 0,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const members = await client.getMembers('100')

      expect(members).toHaveLength(2)
      expect(members[0]).toEqual({
        user_id: '42',
        nickname: 'Alice',
        profile_image_url: 'https://kakao.com/p/alice.jpg',
        full_profile_image_url: 'https://kakao.com/p/alice-full.jpg',
        original_profile_image_url: 'https://kakao.com/p/alice-orig.jpg',
        status_message: 'hi',
        country_iso: 'KR',
        user_type: 100,
        open_token: null,
        open_profile_link_id: null,
        open_permission: null,
      })
      expect(members[1]).toEqual({
        user_id: '43',
        nickname: 'Bob',
        profile_image_url: 'https://kakao.com/p/bob.jpg',
        full_profile_image_url: 'https://kakao.com/p/bob-full.jpg',
        original_profile_image_url: 'https://kakao.com/p/bob-orig.jpg',
        status_message: null,
        country_iso: null,
        user_type: 1000,
        open_token: 12345,
        open_profile_link_id: '99',
        open_permission: 4,
      })
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('rejects a partial GETMEM snapshot without entering the room', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(3)).mockResolvedValueOnce(memberChannelInfo(3))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            {
              userId: makeLong(42),
              nickName: 'Alice',
              type: 100,
              profileImageUrl: 'https://kakao.com/p/alice.jpg',
            },
          ],
          token: 0,
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.getMembers('100')).rejects.toMatchObject({
        code: 'get_members_failed',
      })
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('returns a stable empty snapshot for a zero-member room without CHATONROOM', async () => {
      mockGetChannelInfo.mockResolvedValue(memberChannelInfo(0))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: { members: [] },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const snapshot = await client.getMemberSnapshot('100')

      expect(snapshot).toMatchObject({
        chat_id: '100',
        active_members: 0,
        complete: true,
        consistency_basis: 'stable_double_read_chatinfo_getmem',
      })
      expect(snapshot.members).toEqual([])
      expect(mockGetAllMembers).toHaveBeenCalledTimes(2)
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('returns a stable CHATINFO GETMEM snapshot without CHATONROOM', async () => {
      const visible = [
        {
          userId: makeLong(42),
          nickName: 'Alice',
          type: 100,
        },
      ]
      mockGetChannelInfo
        .mockResolvedValueOnce(memberChannelInfo(2, visible))
        .mockResolvedValueOnce(memberChannelInfo(2, visible))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            visible[0],
            {
              userId: makeLong(43),
              nickName: 'Bob',
              type: 100,
            },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      const snapshot = await client.getMemberSnapshot('100')

      expect(snapshot).toMatchObject({
        chat_id: '100',
        active_members: 2,
        complete: true,
        consistency_basis: 'stable_double_read_chatinfo_getmem',
      })
      expect(snapshot.members.map((member) => member.user_id)).toEqual(['42', '43'])
      expect(mockGetAllMembers).toHaveBeenCalledTimes(2)
      expect(mockGetChannelInfo).toHaveBeenCalledTimes(2)
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('fails closed when active membership changes across the snapshot', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(2)).mockResolvedValueOnce(memberChannelInfo(3))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            { userId: makeLong(42), nickName: 'Alice' },
            { userId: makeLong(43), nickName: 'Bob' },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('fails closed on a same-cardinality hidden member swap', async () => {
      const visible = [{ userId: makeLong(42), nickName: 'Visible' }]
      mockGetChannelInfo
        .mockResolvedValueOnce(memberChannelInfo(2, visible))
        .mockResolvedValueOnce(memberChannelInfo(2, visible))
      mockGetAllMembers
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            members: [visible[0], { userId: makeLong(43), nickName: 'Departed' }],
          },
        })
        .mockResolvedValueOnce({
          statusCode: 0,
          body: {
            members: [visible[0], { userId: makeLong(44), nickName: 'Joined' }],
          },
        })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })

      client.close()
    })

    it('fails closed on malformed CHATINFO member identity', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1, [{ userId: {}, nickName: 'Malformed' }]))

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })
      expect(mockGetAllMembers).not.toHaveBeenCalled()

      client.close()
    })

    it('fails closed on malformed GETMEM member identity', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1))
      mockGetAllMembers.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          members: [{ userId: '42', nickName: 'Malformed string id' }],
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })

      client.close()
    })

    it('fails closed on duplicate GETMEM identity without CHATONROOM', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(2))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            { userId: makeLong(42), nickName: 'Alice' },
            { userId: makeLong(42), nickName: 'Duplicate' },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    it('fails closed on CHATINFO chat id mismatch before GETMEM', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1, [], 101))

      const client = await new KakaoTalkClient().login({
        oauthToken: 'token',
        userId: 'user1',
        deviceUuid: 'device1',
      })
      await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
        code: 'get_member_snapshot_failed',
      })
      expect(mockGetAllMembers).not.toHaveBeenCalled()
      expect(mockGetChatInfo).not.toHaveBeenCalled()

      client.close()
    })

    describe('partial and room-entry snapshots', () => {
      const memberRecord = (id: number) => ({ userId: makeLong(id), nickName: `Member ${id}` })
      const memberRange = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, index) => memberRecord(from + index))
      const getMemResponse = (members: Array<Record<string, unknown>>) => ({ statusCode: 0, body: { members } })
      const roomEntryResponse = (ids: number[]) => ({ statusCode: 0, body: { mi: ids.map((id) => makeLong(id)) } })
      const idRange = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index)

      // MEMBER answers every requested id unless it is listed in `omit`.
      function answerMemberRequests(omit: number[] = []) {
        mockGetMembersByIds.mockImplementation(((_chatId: unknown, ids: Long[]) =>
          Promise.resolve({
            statusCode: 0,
            body: {
              members: ids
                .map((id) => id.toNumber())
                .filter((id) => !omit.includes(id))
                .map(memberRecord),
            },
          })) as never)
      }

      function requestedBatchSizes(): number[] {
        return mockGetMembersByIds.mock.calls.map((call) => (call as unknown as [unknown, Long[]])[1].length)
      }

      async function loggedInClient(userId = 'user1') {
        return new KakaoTalkClient().login({ oauthToken: 'token', userId, deviceUuid: 'device1' })
      }

      it('keeps failing closed by default when GETMEM is stable but short of activeMembers', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 2)))

        const client = await loggedInClient()
        await expect(client.getMemberSnapshot('100')).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
          message: 'member_snapshot_changed_or_incomplete',
        })
        await expect(client.getMemberSnapshot('100', { allowPartial: false })).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
        })
        expect(mockGetMembersByIds).not.toHaveBeenCalled()

        client.close()
      })

      it('returns a read-only partial snapshot with allowPartial', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 2)))

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowPartial: true })

        expect(snapshot).toMatchObject({
          chat_id: '100',
          active_members: 3,
          complete: false,
          consistency_basis: 'stable_double_read_chatinfo_getmem',
          incomplete_reason: 'member_count_mismatch',
        })
        expect(snapshot.members.map((member) => member.user_id)).toEqual(['1', '2'])
        expect(mockGetMembersByIds).not.toHaveBeenCalled()

        client.close()
      })

      it('reports membership_changed when read-only observations disagree', async () => {
        mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(2)).mockResolvedValueOnce(memberChannelInfo(3))
        mockGetAllMembers
          .mockResolvedValueOnce(getMemResponse(memberRange(1, 2)))
          .mockResolvedValueOnce(getMemResponse(memberRange(1, 3)))

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowPartial: true })

        expect(snapshot).toMatchObject({
          active_members: 3,
          complete: false,
          incomplete_reason: 'membership_changed',
        })
        expect(snapshot.members).toHaveLength(3)

        client.close()
      })

      it('still fails closed on duplicate GETMEM ids with allowPartial', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(2))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1), memberRecord(1)]))

        const client = await loggedInClient()
        await expect(client.getMemberSnapshot('100', { allowPartial: true })).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
        })

        client.close()
      })

      it('does not enter the room when the read-only snapshot is complete', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(2))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 2)))

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true })

        expect(snapshot).toMatchObject({ complete: true, consistency_basis: 'stable_double_read_chatinfo_getmem' })
        expect(mockGetChatInfo).not.toHaveBeenCalled()
        expect(mockGetMembersByIds).not.toHaveBeenCalled()

        client.close()
      })

      it('fills missing ids from CHATONROOM with MEMBER batches of 100', async () => {
        // 251 active members, GETMEM returns 50, so 201 ids need MEMBER: 100 + 100 + 1.
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(251))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 50)))
        // Duplicate ids in `mi` are collapsed.
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([...idRange(1, 251), 7, 251]))
        answerMemberRequests()

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true })

        expect(snapshot).toMatchObject({
          chat_id: '100',
          active_members: 251,
          complete: true,
          consistency_basis: 'chatonroom_ids_member_batch',
        })
        expect(new Set(snapshot.members.map((member) => member.user_id)).size).toBe(251)
        expect(requestedBatchSizes()).toEqual([100, 100, 1])
        // GETMEM already returned ids 1..50, so MEMBER never asks for them.
        const requested = mockGetMembersByIds.mock.calls.flatMap((call) =>
          (call as unknown as [unknown, Long[]])[1].map((id) => id.toNumber()),
        )
        expect(requested).toEqual(idRange(51, 251))
        expect(mockGetChatInfo).toHaveBeenCalledTimes(1)
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('sends exactly one full MEMBER batch at the 100-id boundary', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(110))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 10)))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse(idRange(1, 110)))
        answerMemberRequests()

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true })

        expect(snapshot.complete).toBe(true)
        expect(requestedBatchSizes()).toEqual([100])
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('adds the logged-in user when CHATONROOM omits it', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2]))
        answerMemberRequests()

        const client = await loggedInClient('3')
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true })

        expect(snapshot.complete).toBe(true)
        expect(snapshot.members.map((member) => member.user_id).sort()).toEqual(['1', '2', '3'])
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('fails closed by default when MEMBER leaves an id unresolved', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(150))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 20)))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse(idRange(1, 150)))
        answerMemberRequests([99])

        const client = await loggedInClient()
        await expect(client.getMemberSnapshot('100', { allowRoomEntry: true })).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
          message: 'member_snapshot_changed_or_incomplete',
        })
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('returns a partial room-entry snapshot when MEMBER leaves an id unresolved', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(150))
        mockGetAllMembers.mockResolvedValue(getMemResponse(memberRange(1, 20)))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse(idRange(1, 150)))
        answerMemberRequests([99])

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true })

        expect(snapshot).toMatchObject({
          active_members: 150,
          complete: false,
          consistency_basis: 'chatonroom_ids_member_batch',
          incomplete_reason: 'member_count_mismatch',
        })
        expect(snapshot.members).toHaveLength(149)
        expect(snapshot.members.some((member) => member.user_id === '99')).toBe(false)
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('ignores MEMBER records for ids that were not requested', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3]))
        mockGetMembersByIds.mockResolvedValue({
          statusCode: 0,
          body: { members: [memberRecord(2), memberRecord(3), memberRecord(404)] },
        } as never)

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true })

        expect(snapshot.members.map((member) => member.user_id).sort()).toEqual(['1', '2', '3'])
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('fails closed on duplicate MEMBER ids even with allowPartial', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3]))
        mockGetMembersByIds.mockResolvedValue({
          statusCode: 0,
          body: { members: [memberRecord(2), memberRecord(2), memberRecord(3)] },
        } as never)

        const client = await loggedInClient()
        await expect(
          client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true }),
        ).rejects.toMatchObject({ code: 'get_member_snapshot_failed' })
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('fails closed when a MEMBER response has no members field even with allowPartial', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3]))
        mockGetMembersByIds.mockResolvedValue({ statusCode: 0, body: {} } as never)

        const client = await loggedInClient()
        await expect(
          client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true }),
        ).rejects.toMatchObject({ code: 'get_member_snapshot_failed' })
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('fails closed when a GETMEM response has no members field even with allowPartial', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue({ statusCode: 0, body: {} } as never)

        const client = await loggedInClient()
        await expect(client.getMemberSnapshot('100', { allowPartial: true })).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
        })

        client.close()
      })

      it('fails closed when CHATONROOM has no member id list', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue({ statusCode: 0, body: {} })

        const client = await loggedInClient()
        await expect(
          client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true }),
        ).rejects.toMatchObject({ code: 'get_member_snapshot_failed' })
        expect(mockGetMembersByIds).not.toHaveBeenCalled()
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('reports membership_changed when CHATINFO changes during room-entry collection', async () => {
        // Read-only pass: stable but short. Room-entry pass: 3 active before, 4 after.
        mockGetChannelInfo
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(4))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3]))
        answerMemberRequests()

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true })
        expect(snapshot).toMatchObject({
          active_members: 4,
          complete: false,
          consistency_basis: 'chatonroom_ids_member_batch',
          incomplete_reason: 'membership_changed',
        })
        expect(mockGetChannelInfo).toHaveBeenCalledTimes(4)
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('fails closed by default when CHATINFO changes during room-entry collection', async () => {
        mockGetChannelInfo
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(3))
          .mockResolvedValueOnce(memberChannelInfo(2))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3]))
        answerMemberRequests()

        const client = await loggedInClient()
        await expect(client.getMemberSnapshot('100', { allowRoomEntry: true })).rejects.toMatchObject({
          code: 'get_member_snapshot_failed',
        })
        mockGetChatInfo.mockClear()

        client.close()
      })

      it('reports member_count_mismatch when CHATONROOM ids exceed activeMembers', async () => {
        mockGetChannelInfo.mockResolvedValue(memberChannelInfo(3))
        mockGetAllMembers.mockResolvedValue(getMemResponse([memberRecord(1)]))
        mockGetChatInfo.mockResolvedValue(roomEntryResponse([1, 2, 3, 4]))
        answerMemberRequests()

        const client = await loggedInClient()
        const snapshot = await client.getMemberSnapshot('100', { allowRoomEntry: true, allowPartial: true })
        expect(snapshot).toMatchObject({ complete: false, incomplete_reason: 'member_count_mismatch' })
        mockGetChatInfo.mockClear()

        client.close()
      })
    })

    it('normalizes missing user_type to null and treats pli=0 as absent', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(3)).mockResolvedValueOnce(memberChannelInfo(3))
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: {
          members: [
            { userId: makeLong(1), nickName: 'NoType' },
            { userId: makeLong(2), nickName: 'ZeroPli', type: 1000, pli: makeLong(0) },
            { userId: makeLong(3), nickName: 'NumericZeroPli', type: 1000, pli: 0 },
          ],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const members = await client.getMembers('100')

      expect(members[0].user_type).toBeNull()
      expect(members[0].open_profile_link_id).toBeNull()
      expect(members[1].user_type).toBe(1000)
      expect(members[1].open_profile_link_id).toBeNull()
      expect(members[2].open_profile_link_id).toBeNull()

      client.close()
    })

    it('wraps GETMEM failures as KakaoTalkError get_members_failed', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1))
      mockGetAllMembers.mockRejectedValueOnce(new Error('Network error'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembers('100')
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('throws on synthetic disconnect packet from GETMEM (statusCode != 0)', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1))
      mockGetAllMembers.mockResolvedValueOnce({
        statusCode: -1,
        body: { error: 'connection closed' },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembers('100')
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('throws on GETMEM body.status nonzero', async () => {
      mockGetChannelInfo.mockResolvedValueOnce(memberChannelInfo(1))
      mockGetAllMembers.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: -500 },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembers('100')
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('getMembersByIds passes parsed Long IDs to MEMBER request', async () => {
      mockGetMembersByIds.mockResolvedValueOnce({
        statusCode: 0,
        body: {
          chatId: makeLong(100),
          members: [{ userId: makeLong(42), nickName: 'Alice', type: 100 }],
        },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const members = await client.getMembersByIds('100', ['42', '43', '99'])

      expect(members).toHaveLength(1)
      expect(members[0].nickname).toBe('Alice')
      expect(mockGetMembersByIds).toHaveBeenCalledTimes(1)

      // Verify the actual LOCO call args, not just the call count: chatId is a
      // Long-shaped { low, high } and memberIds is a list of Longs in the order
      // the SDK consumer passed them. Guards against accidentally sending raw
      // strings or losing IDs — both fail silently server-side.
      const [chatIdArg, memberIdsArg] = mockGetMembersByIds.mock.calls[0] as [
        { low: number; high: number },
        Array<{ low: number; high: number }>,
      ]
      expect(chatIdArg).toMatchObject({ low: 100, high: 0 })
      expect(memberIdsArg).toHaveLength(3)
      expect(memberIdsArg[0]).toMatchObject({ low: 42, high: 0 })
      expect(memberIdsArg[1]).toMatchObject({ low: 43, high: 0 })
      expect(memberIdsArg[2]).toMatchObject({ low: 99, high: 0 })

      client.close()
    })

    it('wraps MEMBER failures as KakaoTalkError get_members_failed', async () => {
      mockGetMembersByIds.mockRejectedValueOnce(new Error('Network error'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembersByIds('100', ['42'])
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('throws on synthetic disconnect packet from MEMBER (statusCode != 0)', async () => {
      mockGetMembersByIds.mockResolvedValueOnce({
        statusCode: -1,
        body: { error: 'connection closed' },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembersByIds('100', ['42'])
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('throws on MEMBER body.status nonzero', async () => {
      mockGetMembersByIds.mockResolvedValueOnce({
        statusCode: 0,
        body: { status: -500 },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembersByIds('100', ['42'])
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('get_members_failed')
      }

      client.close()
    })

    it('getMembers throws KakaoTalkError invalid_chat_id without contacting LOCO', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembers('not-a-number')
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_chat_id')
      }
      expect(mockGetAllMembers).not.toHaveBeenCalled()
      expect(mockGetChannelInfo).not.toHaveBeenCalled()
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      expect(mockLogin).not.toHaveBeenCalled()

      client.close()
    })

    it('getMembersByIds throws invalid_chat_id for bad chatId without contacting LOCO', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembersByIds('not-a-number', ['42'])
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_chat_id')
      }
      expect(mockGetMembersByIds).not.toHaveBeenCalled()
      expect(mockLogin).not.toHaveBeenCalled()

      client.close()
    })

    it('getMembersByIds throws invalid_user_id for bad userId without contacting LOCO', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      try {
        await client.getMembersByIds('100', ['42', 'bogus', '99'])
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('invalid_user_id')
      }
      expect(mockGetMembersByIds).not.toHaveBeenCalled()
      expect(mockLogin).not.toHaveBeenCalled()

      client.close()
    })

    it('getMembersByIds returns [] without contacting LOCO when userIds is empty', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const result = await client.getMembersByIds('100', [])

      expect(result).toEqual([])
      expect(mockGetMembersByIds).not.toHaveBeenCalled()
      expect(mockLogin).not.toHaveBeenCalled()

      client.close()
    })

    it('reconnects and retries getMembers after silent disconnect (full executeWithReconnect path)', async () => {
      // Earlier tests verify assertLocoOk throws on a synthetic-disconnect packet,
      // but they don't exercise the reconnect path: executeWithReconnect only
      // retries when the underlying socket also closed (state.session !== this.state.session).
      // This test fires the captured onClose callback before the rejection so the
      // client's state is nulled, then verifies the operation is retried against
      // a fresh session and the second response is returned to the caller.
      const closeHandlers: Array<() => void> = []
      mockOnClose.mockImplementation((handler: () => void) => {
        closeHandlers.push(handler)
      })

      mockGetAllMembers.mockImplementationOnce(() => {
        // Fire the close handler captured during the first session's setup —
        // simulates the LOCO TCP socket closing while the GETMEM is in flight.
        // executeWithReconnect sees state.session !== this.state.session and retries.
        const handler = closeHandlers[0]
        if (handler) handler()
        return Promise.resolve({ statusCode: -1, body: { error: 'connection closed' } })
      })
      mockGetAllMembers.mockResolvedValue({
        statusCode: 0,
        body: { members: [{ userId: makeLong(42), nickName: 'Alice', type: 100 }] },
      })
      mockGetChannelInfo
        .mockResolvedValueOnce(memberChannelInfo(1))
        .mockResolvedValueOnce(memberChannelInfo(1))
        .mockResolvedValueOnce(memberChannelInfo(1))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      const members = await client.getMembers('100')

      expect(members).toHaveLength(1)
      expect(members[0].nickname).toBe('Alice')
      expect(mockGetAllMembers).toHaveBeenCalledTimes(3)
      expect(mockGetChatInfo).not.toHaveBeenCalled()
      // Login fires twice: once for the initial connect, once for the reconnect
      // after the captured onClose handler invalidated this.state.
      expect(mockLogin).toHaveBeenCalledTimes(2)

      client.close()
    })
  })

  describe('openChannelChat', () => {
    const mockFetch = mock((_url: string, _init?: RequestInit) => Promise.resolve(new Response()))

    beforeEach(() => {
      mockFetch.mockReset()
      globalThis.fetch = mockFetch as unknown as typeof fetch
    })

    function channelProfile(id: number, name: string): Response {
      return new Response(JSON.stringify({ cards: [{ key: 'brand' }, { key: 'profile', profile: { id, name } }] }))
    }

    async function loggedInClient(): Promise<KakaoTalkClient> {
      return new KakaoTalkClient().login({
        oauthToken: 'mytoken',
        userId: 'user42',
        deviceUuid: 'device1',
        deviceType: 'tablet',
      })
    }

    it('resolves the channel, adds it, and returns the PlusChat id without losing 64-bit precision', async () => {
      mockFetch
        .mockResolvedValueOnce(channelProfile(380397817, 'Snapsun'))
        .mockResolvedValueOnce(
          new Response(
            '{"status":0,"friend":{"userId":380397817,"nickName":"Snapsun","directChatId":9007199254740993}}',
          ),
        )

      const client = await loggedInClient()
      const result = await client.openChannelChat('_pxaZxeb')

      expect(result).toEqual({ chat_id: '9007199254740993', channel_user_id: '380397817', channel_name: 'Snapsun' })
      expect(mockFetch.mock.calls[0][0]).toBe('https://pf.kakao.com/rocket-web/web/v2/profiles/_pxaZxeb')
      expect(mockFetch.mock.calls[1][0]).toBe('https://katalk.kakao.com/android/friends/add/380397817.json?pa=')
      const headers = mockFetch.mock.calls[1][1]?.headers as Record<string, string>
      expect(headers.Authorization).toBe('mytoken-device1')
      client.close()
    })

    it('checks a numeric user ID against the channel profile before adding it', async () => {
      mockFetch
        .mockResolvedValueOnce(channelProfile(25411718, 'Kakao'))
        .mockResolvedValueOnce(new Response('{"status":0,"friend":{"directChatId":4749795657349314}}'))

      const client = await loggedInClient()
      const result = await client.openChannelChat('25411718')

      expect(mockFetch.mock.calls[0][0]).toBe('https://pf.kakao.com/rocket-web/web/v2/profiles/25411718')
      expect(result).toEqual({ chat_id: '4749795657349314', channel_user_id: '25411718', channel_name: 'Kakao' })
      client.close()
    })

    it('throws channel_not_found and adds nothing when the channel profile does not exist', async () => {
      mockFetch.mockResolvedValueOnce(new Response('{}', { status: 404 }))

      const client = await loggedInClient()
      await expect(client.openChannelChat('_missing')).rejects.toMatchObject({ code: 'channel_not_found' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
      client.close()
    })

    it.each([429, 503])(
      'throws channel_lookup_failed and adds nothing when the profile lookup returns HTTP %d',
      async (status) => {
        mockFetch.mockResolvedValueOnce(new Response('', { status }))

        const client = await loggedInClient()
        const error = await client.openChannelChat('_pxaZxeb').catch((e: unknown) => e)
        expect(error).toMatchObject({ code: 'channel_lookup_failed' })
        expect((error as Error).message).toContain(`HTTP ${status}`)
        expect(mockFetch).toHaveBeenCalledTimes(1)
        client.close()
      },
    )

    it('asks the pre-send hook before adding the channel and adds nothing when it denies', async () => {
      // given
      mockFetch.mockResolvedValueOnce(channelProfile(380397817, 'Snapsun'))
      const events: hooks.PreSendEvent[] = []
      const hook = spyOn(hooks, 'runPreSendHook').mockImplementation(async (event) => {
        events.push(event)
        throw new hooks.PreSendDeniedError('Outbound policy denied')
      })
      const client = await loggedInClient()

      try {
        // when
        const pending = client.openChannelChat('_pxaZxeb')

        // then
        await expect(pending).rejects.toMatchObject({ code: 'PRE_SEND_DENIED' })
        expect(events).toEqual([
          {
            version: 1,
            platform: 'kakaotalk',
            account: 'user42',
            action: 'join',
            target: { id: '380397817', kind: 'channel' },
          },
        ])
        expect(mockFetch).toHaveBeenCalledTimes(1)
      } finally {
        hook.mockRestore()
        client.close()
      }
    })

    it('throws client_closed without any request when the client was closed before the call', async () => {
      const client = await loggedInClient()
      client.close()

      await expect(client.openChannelChat('_pxaZxeb')).rejects.toMatchObject({ code: 'client_closed' })
      expect(mockFetch).not.toHaveBeenCalled()
    })

    it('throws client_closed and adds nothing when the client is closed during the profile lookup', async () => {
      const client = await loggedInClient()
      mockFetch.mockImplementationOnce(async () => {
        client.close()
        return channelProfile(380397817, 'Snapsun')
      })

      await expect(client.openChannelChat('_pxaZxeb')).rejects.toMatchObject({ code: 'client_closed' })
      expect(mockFetch).toHaveBeenCalledTimes(1)
    })

    it('throws invalid_channel without any request for a malformed channel', async () => {
      const client = await loggedInClient()
      await expect(client.openChannelChat('pf.kakao.com/_x')).rejects.toMatchObject({ code: 'invalid_channel' })
      expect(mockFetch).not.toHaveBeenCalled()
      client.close()
    })

    it('throws add_channel_failed with the server status when the add is rejected', async () => {
      mockFetch
        .mockResolvedValueOnce(channelProfile(380397817, 'Snapsun'))
        .mockResolvedValueOnce(new Response('{"status":-950}'))

      const client = await loggedInClient()
      await expect(client.openChannelChat('_pxaZxeb')).rejects.toMatchObject({
        code: 'add_channel_failed',
        serverStatus: -950,
      })
      client.close()
    })

    it('throws channel_chat_missing when the add response has no room', async () => {
      mockFetch
        .mockResolvedValueOnce(channelProfile(380397817, 'Snapsun'))
        .mockResolvedValueOnce(new Response('{"status":0,"friend":{"directChatId":0}}'))

      const client = await loggedInClient()
      await expect(client.openChannelChat('_pxaZxeb')).rejects.toMatchObject({ code: 'channel_chat_missing' })
      client.close()
    })
  })

  describe('getProfile', () => {
    const mockFetch = mock(() => Promise.resolve(new Response()))

    beforeEach(() => {
      mockFetch.mockReset()
      globalThis.fetch = mockFetch as unknown as typeof fetch
    })

    afterEach(() => {
      mockFetch.mockReset()
    })

    function makeJsonResponse(data: unknown, status = 200): Response {
      return new Response(JSON.stringify(data), {
        status,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    it('returns profile data on success', async () => {
      mockFetch
        .mockResolvedValueOnce(
          makeJsonResponse({
            profile: {
              nickName: 'Test User',
              profileImageUrl: 'https://example.com/profile.jpg',
              originalProfileImageUrl: 'https://example.com/original.jpg',
              statusMessage: 'Hello world',
            },
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse({ accountDisplayId: 'testuser123' }))

      const client = await new KakaoTalkClient().login({
        oauthToken: 'mytoken',
        userId: 'user42',
        deviceUuid: 'device1',
      })
      const profile = await client.getProfile()

      expect(profile.user_id).toBe('user42')
      expect(profile.nickname).toBe('Test User')
      expect(profile.profile_image_url).toBe('https://example.com/profile.jpg')
      expect(profile.original_profile_image_url).toBe('https://example.com/original.jpg')
      expect(profile.status_message).toBe('Hello world')
      expect(profile.account_display_id).toBe('testuser123')

      client.close()
    })

    it('throws not_authenticated when not logged in', async () => {
      const client = new KakaoTalkClient()
      try {
        await client.getProfile()
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('not_authenticated')
      }
    })

    it('throws profile_request_failed when profile HTTP request fails', async () => {
      mockFetch
        .mockResolvedValueOnce(makeJsonResponse({}, 401))
        .mockResolvedValueOnce(makeJsonResponse({ accountDisplayId: null }))

      const client = await new KakaoTalkClient().login({
        oauthToken: 'mytoken',
        userId: 'user42',
        deviceUuid: 'device1',
      })
      try {
        await client.getProfile()
        expect.unreachable('should have thrown')
      } catch (e) {
        expect(e).toBeInstanceOf(KakaoTalkError)
        expect((e as KakaoTalkError).code).toBe('profile_request_failed')
      }

      client.close()
    })

    it('returns null account_display_id when more_settings request fails', async () => {
      mockFetch
        .mockResolvedValueOnce(
          makeJsonResponse({
            profile: {
              nickName: 'Test User',
              profileImageUrl: null,
              originalProfileImageUrl: null,
              statusMessage: null,
            },
          }),
        )
        .mockResolvedValueOnce(makeJsonResponse({}, 500))

      const client = await new KakaoTalkClient().login({
        oauthToken: 'mytoken',
        userId: 'user42',
        deviceUuid: 'device1',
      })
      const profile = await client.getProfile()

      expect(profile.user_id).toBe('user42')
      expect(profile.nickname).toBe('Test User')
      expect(profile.account_display_id).toBeNull()

      client.close()
    })
  })

  describe('session lifecycle', () => {
    it('lazy init: does not call login until first method call', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      expect(mockLogin).not.toHaveBeenCalled()
      client.close()
    })

    it('calls login on first method call', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()
      expect(mockLogin).toHaveBeenCalledTimes(1)
      client.close()
    })

    it('reuses session across multiple calls', async () => {
      mockGetChatLogs.mockResolvedValue({
        body: { status: 0, chatLogs: [], eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()
      await client.getMessages('100')

      expect(mockLogin).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('concurrent calls share a single login', async () => {
      // Make login take some time
      mockLogin.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(DEFAULT_LOGIN_RESULT), 50)))
      mockGetChatLogs.mockResolvedValue({
        body: { status: 0, chatLogs: [], eof: true },
      })

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await Promise.all([client.getChats(), client.getMessages('100')])

      expect(mockLogin).toHaveBeenCalledTimes(1)

      client.close()
    })

    it('retries login after failure', async () => {
      mockLogin.mockRejectedValueOnce(new Error('Connection refused')).mockResolvedValueOnce(DEFAULT_LOGIN_RESULT)

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })

      // First call fails
      await expect(client.getChats()).rejects.toThrow(KakaoTalkError)

      // Second call retries and succeeds
      const chats = await client.getChats()
      expect(chats).toHaveLength(2)
      expect(mockLogin).toHaveBeenCalledTimes(2)

      client.close()
    })

    it('close cleans up session state', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()

      client.close()
      expect(mockClose).toHaveBeenCalledTimes(1)
    })

    it('methods throw client_closed after close', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await client.getChats()
      client.close()

      try {
        await client.getChats()
        expect.unreachable('should have thrown')
      } catch (error) {
        expect(error).toBeInstanceOf(KakaoTalkError)
        expect((error as KakaoTalkError).code).toBe('client_closed')
      }
    })

    it('close is idempotent', async () => {
      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      client.close()
      expect(() => client.close()).not.toThrow()
    })

    it('login failure closes the session to prevent socket leak', async () => {
      mockLogin.mockRejectedValue(new Error('Auth failed'))

      const client = await new KakaoTalkClient().login({ oauthToken: 'token', userId: 'user1', deviceUuid: 'device1' })
      await expect(client.getChats()).rejects.toThrow()

      // LocoSession.close() should have been called to clean up
      expect(mockClose).toHaveBeenCalledTimes(1)

      client.close()
    })
  })
})
