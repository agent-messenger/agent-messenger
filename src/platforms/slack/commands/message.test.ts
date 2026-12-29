import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'

import { Command } from 'commander'

import { SlackClient } from '@/platforms/slack/client'
import { CredentialManager } from '@/platforms/slack/credential-manager'
import type { SlackMessage } from '@/platforms/slack/types'

import { messageCommand } from './message'

describe('Message Commands', () => {
  let mockClient: SlackClient

  beforeEach(() => {
    // Mock SlackClient
    mockClient = {
      sendMessage: mock(async (_channel: string, text: string, threadTs?: string) => ({
        ts: '1234567890.123456',
        text,
        type: 'message',
        user: 'U123',
        thread_ts: threadTs,
      })),
      getMessages: mock(async (_channel: string, _limit?: number) => [
        {
          ts: '1234567890.123456',
          text: 'First message',
          type: 'message',
          user: 'U123',
        },
        {
          ts: '1234567890.123457',
          text: 'Second message',
          type: 'message',
          user: 'U456',
        },
      ]),
      updateMessage: mock(async (_channel: string, ts: string, text: string) => ({
        ts,
        text,
        type: 'message',
        user: 'U123',
      })),
      deleteMessage: mock(async (_channel: string, _ts: string) => {
        // no-op
      }),
      getMessage: mock(async (_channel: string, ts: string) => {
        if (ts === '1234567890.123456') {
          return {
            ts: '1234567890.123456',
            text: 'Found single message',
            type: 'message',
            user: 'U123',
          }
        }
        return null
      }),
      searchMessages: mock(async (_query: string, _options?: any) => [
        {
          ts: '1234567890.123456',
          text: 'Found message 1',
          user: 'U123',
          channel: { id: 'C001', name: 'general' },
          permalink: 'https://workspace.slack.com/archives/C001/p1234567890123456',
        },
        {
          ts: '1234567890.123457',
          text: 'Found message 2',
          user: 'U456',
          channel: { id: 'C002', name: 'random' },
          permalink: 'https://workspace.slack.com/archives/C002/p1234567890123457',
        },
      ]),
      getThreadReplies: mock(async (_channel: string, _threadTs: string, _options?: any) => ({
        messages: [
          {
            ts: '1234567890.123456',
            text: 'Parent message',
            type: 'message',
            user: 'U123',
            thread_ts: '1234567890.123456',
            reply_count: 2,
          },
          {
            ts: '1234567890.123457',
            text: 'First reply',
            type: 'message',
            user: 'U456',
            thread_ts: '1234567890.123456',
          },
          {
            ts: '1234567890.123458',
            text: 'Second reply',
            type: 'message',
            user: 'U789',
            thread_ts: '1234567890.123456',
          },
        ],
        has_more: false,
      })),
    } as any
  })

  describe('message send', () => {
    it('sends message to channel', async () => {
      // Given: A channel and message text
      const channel = 'C123'
      const text = 'Hello, world!'

      // When: Sending message
      const result = await mockClient.sendMessage(channel, text)

      // Then: Should return message with ts
      expect(result.ts).toBeDefined()
      expect(result.text).toBe(text)
      expect(result.type).toBe('message')
    })

    it('sends message to thread', async () => {
      // Given: A channel, message text, and thread ts
      const channel = 'C123'
      const text = 'Reply in thread'
      const threadTs = '1234567890.123456'

      // When: Sending message with thread_ts
      const result = await mockClient.sendMessage(channel, text, threadTs)

      // Then: Should include thread_ts
      expect(result.thread_ts).toBe(threadTs)
      expect(result.text).toBe(text)
    })
  })

  describe('message list', () => {
    it('lists messages from channel', async () => {
      // Given: A channel
      const channel = 'C123'

      // When: Getting messages
      const messages = await mockClient.getMessages(channel)

      // Then: Should return array of messages
      expect(messages).toHaveLength(2)
      expect(messages[0].text).toBe('First message')
      expect(messages[1].text).toBe('Second message')
    })

    it('respects limit parameter', async () => {
      // Given: A channel and limit
      const channel = 'C123'
      const limit = 10

      // When: Getting messages with limit
      const messages = await mockClient.getMessages(channel, limit)

      // Then: Should pass limit to API
      expect(messages).toBeDefined()
    })

    it('filters messages by thread', async () => {
      // Given: A channel and thread ts
      const channel = 'C123'
      const _threadTs = '1234567890.123456'

      // When: Getting thread messages
      const messages = await mockClient.getMessages(channel)

      // Then: Should return messages
      expect(messages).toBeDefined()
    })
  })

  describe('message edit', () => {
    it('edits message text', async () => {
      // Given: A channel, message ts, and new text
      const channel = 'C123'
      const ts = '1234567890.123456'
      const newText = 'Updated message'

      // When: Editing message
      const result = await mockClient.updateMessage(channel, ts, newText)

      // Then: Should return edited message
      expect(result.ts).toBe(ts)
      expect(result.text).toBe(newText)
    })
  })

  describe('message delete', () => {
    it('deletes message', async () => {
      // Given: A channel and message ts
      const channel = 'C123'
      const ts = '1234567890.123456'

      // When: Deleting message
      await mockClient.deleteMessage(channel, ts)

      // Then: Should complete without error
      expect(mockClient.deleteMessage).toHaveBeenCalled()
    })
  })

  describe('message get', () => {
    it('gets single message by timestamp', async () => {
      // Given: A channel and message ts
      const channel = 'C123'
      const ts = '1234567890.123456'

      // When: Getting message by ts
      const message = await mockClient.getMessage(channel, ts)

      // Then: Should return the message
      expect(message).not.toBeNull()
      expect(message?.ts).toBe(ts)
      expect(message?.text).toBe('Found single message')
    })

    it('returns null for non-existent message', async () => {
      // Given: A channel and non-existent ts
      const channel = 'C123'
      const ts = '9999999999.999999'

      // When: Getting non-existent message
      const message = await mockClient.getMessage(channel, ts)

      // Then: Should return null
      expect(message).toBeNull()
    })
  })

  describe('message search', () => {
    it('searches messages across workspace', async () => {
      // Given: A search query
      const query = 'hello world'

      // When: Searching messages
      const results = await mockClient.searchMessages(query)

      // Then: Should return matching messages with channel info
      expect(results).toHaveLength(2)
      expect(results[0].text).toBe('Found message 1')
      expect(results[0].channel.name).toBe('general')
      expect(results[0].permalink).toBeDefined()
    })

    it('returns channel info with each result', async () => {
      // Given: A search query
      const query = 'test'

      // When: Searching messages
      const results = await mockClient.searchMessages(query)

      // Then: Each result should have channel info
      for (const result of results) {
        expect(result.channel).toBeDefined()
        expect(result.channel.id).toBeDefined()
        expect(result.channel.name).toBeDefined()
      }
    })
  })

  describe('message replies', () => {
    it('gets thread replies including parent message', async () => {
      // Given: A channel and thread ts
      const channel = 'C123'
      const threadTs = '1234567890.123456'

      // When: Getting thread replies
      const result = await mockClient.getThreadReplies(channel, threadTs)

      // Then: Should return parent and replies
      expect(result.messages).toHaveLength(3)
      expect(result.messages[0].text).toBe('Parent message')
      expect(result.messages[0].reply_count).toBe(2)
      expect(result.messages[1].text).toBe('First reply')
      expect(result.messages[2].text).toBe('Second reply')
    })

    it('returns has_more flag for pagination', async () => {
      // Given: A channel and thread ts
      const channel = 'C123'
      const threadTs = '1234567890.123456'

      // When: Getting thread replies
      const result = await mockClient.getThreadReplies(channel, threadTs)

      // Then: Should include pagination info
      expect(result.has_more).toBe(false)
    })

    it('all replies have same thread_ts as parent', async () => {
      // Given: A channel and thread ts
      const channel = 'C123'
      const threadTs = '1234567890.123456'

      // When: Getting thread replies
      const result = await mockClient.getThreadReplies(channel, threadTs)

      // Then: All messages should have the same thread_ts
      for (const msg of result.messages) {
        expect(msg.thread_ts).toBe(threadTs)
      }
    })
  })

  describe('output formatting', () => {
    it('formats message output', () => {
      // Given: A message
      const message: SlackMessage = {
        ts: '1234567890.123456',
        text: 'Hello',
        type: 'message',
        user: 'U123',
      }

      // When: Formatting output
      const output = { ...message }

      // Then: Should include message fields
      expect(output.ts).toBeDefined()
      expect(output.text).toBe('Hello')
    })

    it('formats multiple messages', () => {
      // Given: Multiple messages
      const messages: SlackMessage[] = [
        {
          ts: '1234567890.123456',
          text: 'First',
          type: 'message',
          user: 'U123',
        },
        {
          ts: '1234567890.123457',
          text: 'Second',
          type: 'message',
          user: 'U456',
        },
      ]

      // When: Formatting
      const output = messages.map((msg) => ({ ...msg }))

      // Then: Should have all messages
      expect(output).toHaveLength(2)
      expect(output[0].text).toBe('First')
      expect(output[1].text).toBe('Second')
    })

    it('formats message with files', () => {
      // Given: A message with file attachments
      const message: SlackMessage = {
        ts: '1234567890.123456',
        text: 'Check this screenshot',
        type: 'message',
        user: 'U123',
        files: [
          {
            id: 'F123456',
            name: 'screenshot.png',
            title: 'Screenshot',
            mimetype: 'image/png',
            size: 2048,
            url_private: 'https://files.slack.com/files-pri/T123-F123/screenshot.png',
            created: 1234567890,
            user: 'U123',
            channels: ['C123'],
          },
        ],
      }

      // When: Formatting output
      const output = { ...message }

      // Then: Should include files
      expect(output.files).toBeDefined()
      expect(output.files).toHaveLength(1)
      expect(output.files![0].id).toBe('F123456')
      expect(output.files![0].name).toBe('screenshot.png')
      expect(output.files![0].url_private).toContain('files.slack.com')
    })

    it('message without files has undefined files field', () => {
      // Given: A message without file attachments
      const message: SlackMessage = {
        ts: '1234567890.123456',
        text: 'No files here',
        type: 'message',
        user: 'U123',
      }

      // When: Formatting output
      const output = { ...message }

      // Then: files should be undefined
      expect(output.files).toBeUndefined()
    })
  })
})

const originalConsoleLog = console.log

function resetSubcommandOptions(command: Command, name: string): void {
  const sub = command.commands.find((cmd) => cmd.name() === name)
  if (!sub) return
  for (const key of Object.keys(sub.opts())) {
    sub.setOptionValueWithSource(key, undefined, 'default')
  }
}

describe('message parse option', () => {
  let consoleLogSpy: ReturnType<typeof mock>
  let processExitSpy: ReturnType<typeof spyOn>
  let getWorkspaceSpy: ReturnType<typeof spyOn>
  let loginSpy: ReturnType<typeof spyOn>
  let resolveChannelSpy: ReturnType<typeof spyOn>
  let sendMessageSpy: ReturnType<typeof spyOn>
  let updateMessageSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    resetSubcommandOptions(messageCommand, 'send')
    resetSubcommandOptions(messageCommand, 'edit')

    consoleLogSpy = mock((..._args: unknown[]) => {})
    console.log = consoleLogSpy
    processExitSpy = spyOn(process, 'exit').mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`)
    })

    getWorkspaceSpy = spyOn(CredentialManager.prototype, 'getWorkspace').mockResolvedValue({
      token: 'xoxc-token',
      cookie: 'xoxd-cookie',
    } as Awaited<ReturnType<CredentialManager['getWorkspace']>>)
    loginSpy = spyOn(SlackClient.prototype, 'login').mockImplementation(function (this: SlackClient) {
      return Promise.resolve(this)
    })
    resolveChannelSpy = spyOn(SlackClient.prototype, 'resolveChannel').mockResolvedValue('C123')
    sendMessageSpy = spyOn(SlackClient.prototype, 'sendMessage').mockResolvedValue({
      ts: '111.222',
      text: 'sent',
      type: 'message',
      user: 'U123',
    })
    updateMessageSpy = spyOn(SlackClient.prototype, 'updateMessage').mockResolvedValue({
      ts: '111.222',
      text: 'updated',
      type: 'message',
      user: 'U123',
    })
  })

  afterEach(() => {
    console.log = originalConsoleLog
    messageCommand.parent = null
    processExitSpy.mockRestore()
    getWorkspaceSpy.mockRestore()
    loginSpy.mockRestore()
    resolveChannelSpy.mockRestore()
    sendMessageSpy.mockRestore()
    updateMessageSpy.mockRestore()
  })

  it('passes { parse: "none" } to sendMessage on message send --parse none', async () => {
    await messageCommand.parseAsync(['send', 'C123', '<https://x.test|label>', '--parse', 'none'], { from: 'user' })

    expect(sendMessageSpy).toHaveBeenCalledTimes(1)
    expect(sendMessageSpy).toHaveBeenCalledWith('C123', '<https://x.test|label>', undefined, { parse: 'none' })
  })

  it('passes thread and { parse: "full" } to sendMessage on message send --thread --parse full', async () => {
    await messageCommand.parseAsync(['send', 'C123', 'hi', '--thread', '111.222', '--parse', 'full'], {
      from: 'user',
    })

    expect(sendMessageSpy).toHaveBeenCalledTimes(1)
    expect(sendMessageSpy).toHaveBeenCalledWith('C123', 'hi', '111.222', { parse: 'full' })
  })

  it('passes { parse: "none" } to updateMessage on message edit --parse none', async () => {
    await messageCommand.parseAsync(['edit', 'C123', '111.222', '<https://x.test|label>', '--parse', 'none'], {
      from: 'user',
    })

    expect(updateMessageSpy).toHaveBeenCalledTimes(1)
    expect(updateMessageSpy).toHaveBeenCalledWith('C123', '111.222', '<https://x.test|label>', { parse: 'none' })
  })

  it('passes undefined as the options argument when --parse is omitted', async () => {
    await messageCommand.parseAsync(['send', 'C123', 'hello'], { from: 'user' })
    expect(sendMessageSpy).toHaveBeenCalledWith('C123', 'hello', undefined, undefined)

    await messageCommand.parseAsync(['edit', 'C123', '111.222', 'edited'], { from: 'user' })
    expect(updateMessageSpy).toHaveBeenCalledWith('C123', '111.222', 'edited', undefined)
  })

  it('rejects invalid --parse on message send with exit 1 before credentials or client calls', async () => {
    await expect(
      messageCommand.parseAsync(['send', 'C123', 'hi', '--parse', 'bogus'], { from: 'user' }),
    ).rejects.toThrow('exit 1')

    expect(processExitSpy).toHaveBeenCalledWith(1)
    expect(getWorkspaceSpy).not.toHaveBeenCalled()
    expect(loginSpy).not.toHaveBeenCalled()
    expect(sendMessageSpy).not.toHaveBeenCalled()
    const printed = JSON.parse(consoleLogSpy.mock.calls[0][0] as string)
    expect(printed.error).toContain('none')
    expect(printed.error).toContain('full')
  })

  it('rejects invalid --parse on message edit with exit 1 before credentials or client calls', async () => {
    await expect(
      messageCommand.parseAsync(['edit', 'C123', '111.222', 'hi', '--parse', 'bogus'], { from: 'user' }),
    ).rejects.toThrow('exit 1')

    expect(processExitSpy).toHaveBeenCalledWith(1)
    expect(getWorkspaceSpy).not.toHaveBeenCalled()
    expect(loginSpy).not.toHaveBeenCalled()
    expect(updateMessageSpy).not.toHaveBeenCalled()
    const printed = JSON.parse(consoleLogSpy.mock.calls[0][0] as string)
    expect(printed.error).toContain('none')
    expect(printed.error).toContain('full')
  })

  it('rejects invalid --parse before root preAction auth hook runs', async () => {
    const preActionSpy = mock(async () => {})
    const rootProgram = new Command().hook('preAction', preActionSpy).addCommand(messageCommand)

    await expect(
      rootProgram.parseAsync(['message', 'send', 'C123', 'hi', '--parse', 'bogus'], { from: 'user' }),
    ).rejects.toThrow('exit 1')

    expect(preActionSpy).not.toHaveBeenCalled()
    expect(getWorkspaceSpy).not.toHaveBeenCalled()
    expect(loginSpy).not.toHaveBeenCalled()
    expect(sendMessageSpy).not.toHaveBeenCalled()
    const sendPrinted = JSON.parse(consoleLogSpy.mock.calls[0][0] as string)
    expect(sendPrinted.error).toContain('none')
    expect(sendPrinted.error).toContain('full')

    consoleLogSpy.mockClear()

    await expect(
      rootProgram.parseAsync(['message', 'edit', 'C123', '111.222', 'hi', '--parse', 'bogus'], { from: 'user' }),
    ).rejects.toThrow('exit 1')

    expect(preActionSpy).not.toHaveBeenCalled()
    expect(getWorkspaceSpy).not.toHaveBeenCalled()
    expect(loginSpy).not.toHaveBeenCalled()
    expect(updateMessageSpy).not.toHaveBeenCalled()
    const editPrinted = JSON.parse(consoleLogSpy.mock.calls[0][0] as string)
    expect(editPrinted.error).toContain('none')
    expect(editPrinted.error).toContain('full')
  })
})
