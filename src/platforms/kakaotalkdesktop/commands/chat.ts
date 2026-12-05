import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'

import { KakaoDesktopError } from '../types'
import { createClient, parsePositiveInt, withUsage, type CommonOptions } from './shared'

async function listAction(
  options: CommonOptions & { limit?: string; unread?: boolean; query?: string },
): Promise<void> {
  try {
    const limit = parsePositiveInt(options.limit, 20, '--limit')
    if (options.query !== undefined && options.unread) {
      throw new KakaoDesktopError('--query and --unread cannot be combined.', 'invalid_option')
    }
    const client = createClient(options)
    const chats =
      options.query !== undefined
        ? await client.listChats(limit, options.query)
        : options.unread
          ? await client.unreadChats(limit)
          : await client.listChats(limit)
    console.log(formatOutput(withUsage(client, chats, options.verbose), options.pretty))
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

export const chatCommand = new Command('chat')
  .description('Chats on the KakaoTalk desktop app')
  .addCommand(
    new Command('list')
      .description('List chats from the Chats tab (read-only; nothing is marked read)')
      .option('--limit <n>', 'max chats', '20')
      .option('--unread', 'only chats with an unread badge (not with --query)')
      .option('--query <text>', "rows the list's search shows for this text (finds chats far down the list)")
      .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
      .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
      .option('--max-steps <n>', 'max model steps per task', '20')
      .option('--verbose', 'log actions and token usage to stderr')
      .option('--pretty', 'pretty-print JSON')
      .action(listAction),
  )
