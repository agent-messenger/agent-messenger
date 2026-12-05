import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'
import { warn } from '@/shared/utils/stderr'

import { KakaoDesktopError } from '../types'
import { createClient, parsePositiveInt, withUsage, type CommonOptions } from './shared'

async function listAction(chat: string, options: CommonOptions & { limit?: string }): Promise<void> {
  try {
    const limit = parsePositiveInt(options.limit, 20, '--limit')
    const client = createClient(options)
    const messages = await client.readChat(chat, limit)
    console.log(formatOutput(withUsage(client, messages, options.verbose), options.pretty))
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

async function sendAction(chat: string, text: string, options: CommonOptions & { yes?: boolean }): Promise<void> {
  try {
    if (!options.yes) {
      throw new KakaoDesktopError(
        'Sending posts from a real KakaoTalk account. Re-run with --yes after checking the chat name and text.',
        'confirmation_required',
      )
    }
    const client = createClient(options)
    const result = await client.sendMessage(chat, text)
    console.log(formatOutput(withUsage(client, result, options.verbose), options.pretty))
    if (result.unconfirmed) warn(result.unconfirmed)
    process.exit(result.sent ? 0 : 2)
  } catch (error) {
    handleError(error as Error)
  }
}

const common = (cmd: Command) =>
  cmd
    .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
    .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
    .option('--max-steps <n>', 'max model steps per task', '20')
    .option('--verbose', 'log actions and token usage to stderr')
    .option('--pretty', 'pretty-print JSON')

export const messageCommand = new Command('message')
  .description('Read and send messages through the KakaoTalk desktop app')
  .addCommand(
    common(
      new Command('list')
        .description('Read the last messages of a chat (opens it, so it is marked read)')
        .argument('<chat>', 'chat name as shown in KakaoTalk')
        .option('--limit <n>', 'max messages', '20'),
    ).action(listAction),
  )
  .addCommand(
    common(
      new Command('send')
        .description('Send one message (rate-limited; needs --yes)')
        .argument('<chat>', 'chat name as shown in KakaoTalk')
        .argument('<text>', 'message text')
        .option('--yes', 'confirm sending from the real account'),
    ).action(sendAction),
  )
