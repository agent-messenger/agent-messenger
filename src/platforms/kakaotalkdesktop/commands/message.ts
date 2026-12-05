import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'
import { warn } from '@/shared/utils/stderr'

import { SELF_CHAT, type ChatTarget } from '../client'
import { KakaoDesktopError } from '../types'
import { createClient, parsePositiveInt, withUsage, type CommonOptions } from './shared'

/** `--self` is your own chat (나와의 채팅); a chat argument is always a chat name, taken literally. */
function targetOf(chat: string | undefined, self: boolean | undefined): ChatTarget {
  if (self === true && chat === undefined) return SELF_CHAT
  if (self !== true && chat !== undefined) return chat
  throw new KakaoDesktopError('Give either a chat name or --self.', 'invalid_option')
}

type TargetOptions = CommonOptions & { self?: boolean }

async function listAction(chat: string | undefined, options: TargetOptions & { limit?: string }): Promise<void> {
  try {
    const target = targetOf(chat, options.self)
    const limit = parsePositiveInt(options.limit, 20, '--limit')
    const client = createClient(options)
    const messages = await client.readChat(target, limit)
    console.log(formatOutput(withUsage(client, messages, options.verbose), options.pretty))
    process.exit(0)
  } catch (error) {
    handleError(error as Error)
  }
}

async function sendAction(
  first: string | undefined,
  second: string | undefined,
  options: TargetOptions & { yes?: boolean },
): Promise<void> {
  try {
    // With --self the only argument is the text.
    const [chat, text] = options.self === true && second === undefined ? [undefined, first] : [first, second]
    const target = targetOf(chat, options.self)
    if (text === undefined) throw new KakaoDesktopError('Message text is required.', 'invalid_option')
    if (!options.yes) {
      throw new KakaoDesktopError(
        'Sending posts from a real KakaoTalk account. Re-run with --yes after checking the chat name and text.',
        'confirmation_required',
      )
    }
    const client = createClient(options)
    const result = await client.sendMessage(target, text)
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
        .description('Read the last messages of a chat (opens it, so it is marked read): list <chat> or list --self')
        .argument('[chat]', 'chat name as shown in KakaoTalk, taken literally')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .option('--limit <n>', 'max messages', '20'),
    ).action(listAction),
  )
  .addCommand(
    common(
      new Command('send')
        .description('Send one message (rate-limited; needs --yes): send <chat> <text> or send --self <text>')
        .argument('[chat]', 'chat name as shown in KakaoTalk, taken literally')
        .argument('[text]', 'message text')
        .option('--self', 'your own chat (나와의 채팅) instead of a named chat')
        .option('--yes', 'confirm sending from the real account'),
    ).action(sendAction),
  )
