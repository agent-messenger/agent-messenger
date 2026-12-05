import { afterEach, beforeEach, describe, expect, mock, it } from 'bun:test'

import { KakaoTalkError } from '../client'

const originalConsoleLog = console.log
const originalExit = process.exit
const originalStderrWrite = process.stderr.write

const mockWithKakaoClient = mock(async (_options: unknown, fn: (client: unknown) => Promise<unknown>) => {
  return fn(mockClient)
})

const mockGetChats = mock(() =>
  Promise.resolve([
    { chat_id: 'chat-1', name: 'General', type: 'group', member_count: 5 },
    { chat_id: 'chat-2', name: 'Direct', type: 'direct', member_count: 2 },
  ]),
)

const mockLeaveChat = mock(() => Promise.resolve({ success: true, status_code: 0, chat_id: 'chat-1' }))

const channelChat = { chat_id: '4990167734483578', channel_user_id: '380397817', channel_name: 'Snapsun' }
const mockOpenChannelChat = mock(() => Promise.resolve(channelChat))

const mockClient = {
  getChats: mockGetChats,
  leaveChat: mockLeaveChat,
  openChannelChat: mockOpenChannelChat,
}

mock.module('./shared', () => ({
  withKakaoClient: mockWithKakaoClient,
}))

import { chatCommand } from './chat'

describe('chat commands', () => {
  let consoleLogSpy: ReturnType<typeof mock>

  beforeEach(() => {
    mockWithKakaoClient.mockReset()
    mockGetChats.mockReset()
    mockLeaveChat.mockReset()
    mockOpenChannelChat.mockReset()

    mockWithKakaoClient.mockImplementation(async (_options: unknown, fn: (client: unknown) => Promise<unknown>) => {
      return fn(mockClient)
    })
    mockGetChats.mockImplementation(() =>
      Promise.resolve([
        { chat_id: 'chat-1', name: 'General', type: 'group', member_count: 5 },
        { chat_id: 'chat-2', name: 'Direct', type: 'direct', member_count: 2 },
      ]),
    )
    mockLeaveChat.mockImplementation(() => Promise.resolve({ success: true, status_code: 0, chat_id: 'chat-1' }))
    mockOpenChannelChat.mockImplementation(() => Promise.resolve(channelChat))

    consoleLogSpy = mock((..._args: unknown[]) => {})
    console.log = consoleLogSpy
  })

  afterEach(() => {
    console.log = originalConsoleLog
  })

  describe('list', () => {
    it('lists chat rooms', async () => {
      await chatCommand.parseAsync(['list'], { from: 'user' })

      expect(mockGetChats).toHaveBeenCalled()
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toHaveLength(2)
      expect(output[0].chat_id).toBe('chat-1')
      expect(output[0].name).toBe('General')
    })

    it('passes --search option to getChats', async () => {
      await chatCommand.parseAsync(['list', '--search', 'General'], { from: 'user' })

      const call = mockGetChats.mock.calls[0][0] as { all?: boolean; search?: string }
      expect(call.search).toBe('General')
    })

    it('passes --all flag to getChats', async () => {
      await chatCommand.parseAsync(['list', '--all'], { from: 'user' })

      const call = mockGetChats.mock.calls[0][0] as { all?: boolean; search?: string }
      expect(call.all).toBe(true)
    })

    it('passes account option to withKakaoClient', async () => {
      await chatCommand.parseAsync(['list', '--account', 'my-account'], { from: 'user' })

      expect(mockWithKakaoClient).toHaveBeenCalledWith(
        expect.objectContaining({ account: 'my-account' }),
        expect.any(Function),
      )
    })

    it('outputs empty array when no chats', async () => {
      mockGetChats.mockImplementation(() => Promise.resolve([]))

      await chatCommand.parseAsync(['list'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toEqual([])
    })
  })

  describe('open', () => {
    it('opens the channel chat and prints it', async () => {
      await chatCommand.parseAsync(['open', '--channel', '_pxaZxeb'], { from: 'user' })

      expect(mockOpenChannelChat).toHaveBeenCalledWith('_pxaZxeb')
      expect(JSON.parse(consoleLogSpy.mock.calls[0][0])).toEqual(channelChat)
    })

    it('prints the code and serverStatus of a rejected add and exits non-zero', async () => {
      const written: string[] = []
      process.stderr.write = ((chunk: string | Uint8Array) => {
        written.push(String(chunk))
        return true
      }) as typeof process.stderr.write
      const exitSpy = mock((_code?: number): never => {
        throw new Error('process.exit called')
      })
      process.exit = exitSpy as unknown as typeof process.exit
      mockOpenChannelChat.mockImplementationOnce(() =>
        Promise.reject(
          new KakaoTalkError('Adding channel _pxaZxeb failed: status -950', 'add_channel_failed', {
            serverStatus: -950,
          }),
        ),
      )

      try {
        try {
          await chatCommand.parseAsync(['open', '--channel', '_pxaZxeb'], { from: 'user' })
        } catch {
          // process.exit stub throws to abort the action
        }
      } finally {
        process.exit = originalExit
        process.stderr.write = originalStderrWrite
      }

      expect(exitSpy).toHaveBeenCalledWith(1)
      expect(consoleLogSpy).not.toHaveBeenCalled()
      const line = written.join('')
      expect(JSON.parse(line.slice(line.indexOf('{'), line.lastIndexOf('}') + 1))).toEqual({
        error: 'Adding channel _pxaZxeb failed: status -950',
        code: 'add_channel_failed',
        serverStatus: -950,
      })
    })

    it('passes account option to withKakaoClient', async () => {
      await chatCommand.parseAsync(['open', '--channel', '_pxaZxeb', '--account', 'my-account'], { from: 'user' })

      expect(mockWithKakaoClient).toHaveBeenCalledWith(
        expect.objectContaining({ account: 'my-account' }),
        expect.any(Function),
      )
    })
  })

  describe('leave', () => {
    it('leaves a chat room', async () => {
      await chatCommand.parseAsync(['leave', 'chat-1'], { from: 'user' })

      expect(mockLeaveChat).toHaveBeenCalledWith('chat-1')
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toEqual({ success: true, status_code: 0, chat_id: 'chat-1' })
    })

    it('passes account option to withKakaoClient', async () => {
      await chatCommand.parseAsync(['leave', 'chat-1', '--account', 'my-account'], { from: 'user' })

      expect(mockWithKakaoClient).toHaveBeenCalledWith(
        expect.objectContaining({ account: 'my-account' }),
        expect.any(Function),
      )
    })
  })
})
