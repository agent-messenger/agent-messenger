import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'

import type { KakaoTalkDesktopClient } from '../client'
import { KakaoDesktopError } from '../types'
import { DEFAULT_WATCH, KakaoDesktopWatcher, type WatchEvent } from '../watcher'
import {
  createClient,
  createDesktop,
  parseNonNegativeInt,
  parsePositiveInt,
  reportUsage,
  type CommonOptions,
} from './shared'

async function watchAction(
  options: CommonOptions & { interval?: string; heartbeat?: string; chat?: string[]; peek?: boolean; once?: boolean },
): Promise<void> {
  // Kept for the catch below, so a failed watch still reports the tokens it used.
  let created: KakaoTalkDesktopClient | undefined
  try {
    const intervalS = parsePositiveInt(options.interval, DEFAULT_WATCH.intervalMs / 1000, '--interval')
    if (intervalS < 10) throw new KakaoDesktopError('--interval must be at least 10 seconds.', 'invalid_option')
    const heartbeatTicks = parseNonNegativeInt(options.heartbeat, DEFAULT_WATCH.heartbeatTicks, '--heartbeat')
    const client = createClient(options)
    created = client
    const watcher = new KakaoDesktopWatcher(client, createDesktop(options), {
      ...DEFAULT_WATCH,
      intervalMs: intervalS * 1000,
      heartbeatTicks,
      chats: options.chat ?? [],
      openChats: !options.peek,
    })
    let failed = false
    const emit = (e: WatchEvent) => {
      if (e.type === 'error') failed = true
      process.stdout.write(`${JSON.stringify(e)}\n`)
    }
    if (options.once) {
      for (const e of await watcher.tick()) emit(e)
    } else {
      // The first signal lets the current tick finish; a second one exits at once.
      const onSignal = () => {
        if (watcher.stopping) {
          reportUsage(client, options.verbose)
          process.exit(130)
        }
        watcher.stop()
      }
      process.on('SIGINT', onSignal)
      process.on('SIGTERM', onSignal)
      try {
        await watcher.run(emit)
      } finally {
        process.off('SIGINT', onSignal)
        process.off('SIGTERM', onSignal)
      }
    }
    reportUsage(client, options.verbose)
    process.exit(options.once && failed ? 1 : 0)
  } catch (error) {
    if (created) reportUsage(created, options.verbose)
    handleError(error as Error)
  }
}

export const watchCommand = new Command('watch')
  .description('Poll the screen and emit new messages as JSON lines (model is called only when the screen changes)')
  .option('--interval <seconds>', 'seconds between screenshots (min 10)', '30')
  .option('--heartbeat <ticks>', 'ask the model every N ticks even without a change (0 = never)', '20')
  .option('--chat <name...>', 'only these chats')
  .option('--peek', 'report unread chats without opening them (nothing is marked read)')
  .option('--once', 'run one tick and exit (exit code 1 if it produced an error event)')
  .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
  .option('--model <model>', 'Claude model (default claude-haiku-5-5)')
  .option('--max-steps <n>', 'max model steps per task', '20')
  .option('--verbose', 'log actions and token usage to stderr')
  .action(watchAction)
