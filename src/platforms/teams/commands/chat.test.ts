import { afterEach, beforeEach, expect, mock, spyOn, it } from 'bun:test'

import { TeamsClient } from '../client'
import { TeamsCredentialManager } from '../credential-manager'
import { editAction, getAction, historyAction, listAction, sendAction, typingAction } from './chat'

let clientListChatsSpy: ReturnType<typeof spyOn>
let clientGetChatMessagesSpy: ReturnType<typeof spyOn>
let clientSendChatMessageSpy: ReturnType<typeof spyOn>
let clientEditChatMessageSpy: ReturnType<typeof spyOn>
let clientSendChatTypingSpy: ReturnType<typeof spyOn>
let credManagerLoadSpy: ReturnType<typeof spyOn>
const originalConsoleLog = console.log

beforeEach(() => {
  clientListChatsSpy = spyOn(TeamsClient.prototype, 'listChats').mockResolvedValue([
    { id: '19:1on1@unq.gbl.spaces', type: 'oneOnOne', last_message: 'Hi', last_message_at: '2025-01-29T10:00:00Z' },
    { id: '19:group@thread.tacv2', type: 'group', topic: 'Group Chat' },
  ])

  clientGetChatMessagesSpy = spyOn(TeamsClient.prototype, 'getChatMessages').mockResolvedValue([
    {
      id: 'msg_123',
      channel_id: '19:1on1@unq.gbl.spaces',
      author: { id: 'user_789', displayName: 'Alice' },
      content: 'Hello world',
      timestamp: '2025-01-29T10:00:00Z',
    },
  ])

  clientSendChatMessageSpy = spyOn(TeamsClient.prototype, 'sendChatMessage').mockResolvedValue({
    id: '1704067200000',
    channel_id: '19:1on1@unq.gbl.spaces',
    author: { id: 'ME', displayName: 'Me' },
    content: 'Hello world',
    timestamp: '2025-01-29T10:00:00Z',
  })

  clientEditChatMessageSpy = spyOn(TeamsClient.prototype, 'editChatMessage').mockResolvedValue({
    id: 'msg_123',
    channel_id: '19:1on1@unq.gbl.spaces',
    author: { id: 'ME', displayName: 'Me' },
    content: 'Edited content',
    timestamp: '2025-01-29T10:05:00Z',
  })

  clientSendChatTypingSpy = spyOn(TeamsClient.prototype, 'sendChatTyping').mockResolvedValue(undefined)

  credManagerLoadSpy = spyOn(TeamsCredentialManager.prototype, 'loadConfig').mockResolvedValue({
    current_account: 'personal',
    accounts: {
      personal: {
        token: 'test_token',
        account_type: 'personal' as const,
        current_team: null,
        teams: {},
      },
    },
  })
})

afterEach(() => {
  clientListChatsSpy?.mockRestore()
  clientGetChatMessagesSpy?.mockRestore()
  clientSendChatMessageSpy?.mockRestore()
  clientEditChatMessageSpy?.mockRestore()
  clientSendChatTypingSpy?.mockRestore()
  credManagerLoadSpy?.mockRestore()
  console.log = originalConsoleLog
})

it('list: returns array of chats', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await listAction({ pretty: false })

  expect(consoleSpy).toHaveBeenCalled()
  const output = consoleSpy.mock.calls[0][0]
  expect(output).toContain('19:1on1@unq.gbl.spaces')
  expect(output).toContain('19:group@thread.tacv2')
})

it('history: returns array of messages', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await historyAction('19:1on1@unq.gbl.spaces', { limit: 50, pretty: false })

  expect(consoleSpy).toHaveBeenCalled()
  const output = consoleSpy.mock.calls[0][0]
  expect(output).toContain('msg_123')
  expect(output).toContain('Alice')
})

it('history: falls back to default limit when given a non-positive value', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await historyAction('19:1on1@unq.gbl.spaces', { limit: -5, pretty: false })

  expect(clientGetChatMessagesSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', 50, { includeSystem: undefined })
})

it('send: returns sent message', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await sendAction('19:1on1@unq.gbl.spaces', 'Hello world', { pretty: false })

  expect(consoleSpy).toHaveBeenCalled()
  const output = consoleSpy.mock.calls[0][0]
  expect(output).toContain('Hello world')
  expect(clientSendChatMessageSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', 'Hello world', 'text')
})

it('typing: sends a typing pulse and reports success', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await typingAction('19:1on1@unq.gbl.spaces', { pretty: false })

  expect(clientSendChatTypingSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces')
  expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({ success: true, chat_id: '19:1on1@unq.gbl.spaces' })
})

it('edit: edits a chat message and returns updated content', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await editAction('19:1on1@unq.gbl.spaces', 'msg_123', 'Edited content', { pretty: false })

  expect(clientEditChatMessageSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', 'msg_123', 'Edited content', 'text')
  expect(consoleSpy).toHaveBeenCalled()
  const output = consoleSpy.mock.calls[0][0]
  expect(output).toContain('Edited content')
})

it('send: passes markdown format to the client', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await sendAction('19:1on1@unq.gbl.spaces', '**bold**', { pretty: false, format: 'markdown' })

  expect(clientSendChatMessageSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', '**bold**', 'markdown')
})

it('send: defaults to text format when --format is omitted', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await sendAction('19:1on1@unq.gbl.spaces', 'plain', { pretty: false })

  expect(clientSendChatMessageSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', 'plain', 'text')
})

it('send: passes --reply-to as a quoted reply target', async () => {
  console.log = mock((_msg: string) => {})

  await sendAction('19:group@thread.v2', 'Sounds good', { pretty: false, replyTo: '1700000000000' })

  expect(clientSendChatMessageSpy).toHaveBeenCalledWith('19:group@thread.v2', 'Sounds good', 'text', {
    replyTo: '1700000000000',
  })
})

it('send: forwards an empty --reply-to to the client instead of sending unquoted', async () => {
  console.log = mock((_msg: string) => {})

  await sendAction('19:group@thread.v2', 'Sounds good', { pretty: false, replyTo: '' })

  expect(clientSendChatMessageSpy).toHaveBeenCalledWith('19:group@thread.v2', 'Sounds good', 'text', { replyTo: '' })
})

it('send: rejects an invalid format', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy
  const exitSpy = spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Error(`exit:${code}`)
  })

  try {
    await expect(sendAction('19:1on1@unq.gbl.spaces', 'hi', { pretty: false, format: 'invalid' })).rejects.toThrow(
      'exit:1',
    )

    expect(consoleSpy.mock.calls[0][0]).toContain('Invalid format')
    expect(clientSendChatMessageSpy).not.toHaveBeenCalled()
  } finally {
    // Restore in finally: a failing assertion above would otherwise leave
    // process.exit mocked, so every later test would throw instead of exiting.
    exitSpy.mockRestore()
  }
})

it('edit: passes markdown format to the client', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy

  await editAction('19:1on1@unq.gbl.spaces', 'msg_123', '**bold**', { pretty: false, format: 'markdown' })

  expect(clientEditChatMessageSpy).toHaveBeenCalledWith('19:1on1@unq.gbl.spaces', 'msg_123', '**bold**', 'markdown')
})

it('edit: rejects an invalid format', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy
  const exitSpy = spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new Error(`exit:${code}`)
  })

  try {
    await expect(
      editAction('19:1on1@unq.gbl.spaces', 'msg_123', 'hi', { pretty: false, format: 'invalid' }),
    ).rejects.toThrow('exit:1')

    expect(clientEditChatMessageSpy).not.toHaveBeenCalled()
  } finally {
    // Restore in finally: a failing assertion above would otherwise leave
    // process.exit mocked, so every later test would throw instead of exiting.
    exitSpy.mockRestore()
  }
})

it('history: includes html and files for rich messages', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy
  clientGetChatMessagesSpy.mockResolvedValue([
    {
      id: 'msg_123',
      channel_id: '19:1on1@unq.gbl.spaces',
      author: { id: 'user_789', displayName: 'Alice' },
      content: 'See',
      html: '<p>See</p>',
      files: ['https://us-api.asm.skype.com/v1/objects/0-weu-d1-abc/views/imgo'],
      timestamp: '2025-01-29T10:00:00Z',
    },
  ])

  await historyAction('19:1on1@unq.gbl.spaces', { pretty: false })

  const [message] = JSON.parse(consoleSpy.mock.calls[0][0])
  expect(message.html).toBe('<p>See</p>')
  expect(message.files).toEqual(['https://us-api.asm.skype.com/v1/objects/0-weu-d1-abc/views/imgo'])
})

it('get: returns a single chat message with html and files', async () => {
  const consoleSpy = mock((_msg: string) => {})
  console.log = consoleSpy
  const getChatMessageSpy = spyOn(TeamsClient.prototype, 'getChatMessage').mockResolvedValue({
    id: 'msg_123',
    channel_id: '19:group@thread.v2',
    author: { id: 'user_789', displayName: 'Alice' },
    content: 'Hello',
    html: '<p>Hello</p>',
    files: ['https://contoso-my.sharepoint.com/personal/alice/Documents/report.pdf'],
    timestamp: '2025-01-29T10:00:00Z',
    reply_to_message_id: 'msg_100',
  })

  try {
    await getAction('19:group@thread.v2', 'msg_123', { pretty: false })

    expect(getChatMessageSpy).toHaveBeenCalledWith('19:group@thread.v2', 'msg_123')
    expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({
      id: 'msg_123',
      author: 'Alice',
      content: 'Hello',
      html: '<p>Hello</p>',
      files: ['https://contoso-my.sharepoint.com/personal/alice/Documents/report.pdf'],
      timestamp: '2025-01-29T10:00:00Z',
      reply_to_message_id: 'msg_100',
    })
  } finally {
    getChatMessageSpy.mockRestore()
  }
})

it('history: returns an explicit archive page and continuation cursor', async () => {
  const consoleLogSpy = mock((_msg: string) => {})
  console.log = consoleLogSpy
  const pageSpy = spyOn(TeamsClient.prototype, 'getChatMessagesPage').mockResolvedValue({
    messages: [
      {
        id: 'm1',
        channel_id: 'chat-1',
        author: { id: 'u1', displayName: 'Example User' },
        content: 'Line\nnext',
        timestamp: '2026-01-01',
        raw_content: 'Line<br>next',
        raw: { id: 'm1', content: 'Line<br>next' },
      },
    ],
    next_cursor: 'https://example.test/cursor',
  })
  try {
    await historyAction('chat-1', { limit: 10, page: true, cursor: 'current' } as any)
    expect(pageSpy).toHaveBeenCalledWith('chat-1', 10, 'current', { includeSystem: undefined })
    const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
    expect(output.next_cursor).toBe('https://example.test/cursor')
    expect(output.messages[0].raw_content).toBe('Line<br>next')
    expect(output.messages[0].raw).toBeUndefined()
  } finally {
    pageSpy.mockRestore()
  }
})
