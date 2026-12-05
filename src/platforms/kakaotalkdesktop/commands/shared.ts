import Anthropic from '@anthropic-ai/sdk'

import { KakaoTalkDesktopClient } from '../client'
import { ComputerAgent, DEFAULT_MODEL, type MessagesClient } from '../computer-agent'
import { X11Controller } from '../controller'
import { KakaoDesktopError } from '../types'

export interface CommonOptions {
  display?: string
  model?: string
  maxSteps?: string
  pretty?: boolean
  verbose?: boolean
}

export function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw.trim()) || Number(raw) <= 0) {
    throw new KakaoDesktopError(`${name} must be a positive integer.`, 'invalid_option')
  }
  return Number.parseInt(raw.trim(), 10)
}

export function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback
  if (!/^\d+$/.test(raw.trim())) {
    throw new KakaoDesktopError(`${name} must be a non-negative integer.`, 'invalid_option')
  }
  return Number.parseInt(raw.trim(), 10)
}

/**
 * Model-driven commands send screenshots of the whole X display to Anthropic, so
 * they never fall back to `$DISPLAY`, which is usually a desktop session with other
 * apps and notifications on it. The display is `--display`, else
 * `$KAKAOTALK_DESKTOP_DISPLAY`, else `:99` (the dedicated Xvfb of the Docker image).
 */
export function resolveDisplay(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return flag || env.KAKAOTALK_DESKTOP_DISPLAY || ':99'
}

export function createDesktop(options: CommonOptions): X11Controller {
  return new X11Controller(resolveDisplay(options.display))
}

/** Identity line a Claude Code subscription OAuth token must be used with. */
export const CLAUDE_CODE_SYSTEM_PREFIX = "You are Claude Code, Anthropic's official CLI for Claude."
export const OAUTH_BETA = 'oauth-2025-04-20'

export interface AnthropicAuth {
  /** Constructor options for `new Anthropic()`; `undefined` = the SDK's own resolution. */
  clientOptions?: ConstructorParameters<typeof Anthropic>[0]
  systemPrefix?: string
  source: 'api_key' | 'claude_code_oauth' | 'sdk_default'
}

/**
 * ANTHROPIC_API_KEY wins. Otherwise CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`)
 * is sent as a Bearer token with the OAuth beta header and the Claude Code identity
 * line. Otherwise the SDK resolves ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
 */
export function resolveAnthropicAuth(env: NodeJS.ProcessEnv = process.env): AnthropicAuth {
  if (env.ANTHROPIC_API_KEY) return { source: 'api_key' }
  const oauth = env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
  if (oauth) {
    return {
      source: 'claude_code_oauth',
      clientOptions: { apiKey: null, authToken: oauth, defaultHeaders: { 'anthropic-beta': OAUTH_BETA } },
      systemPrefix: CLAUDE_CODE_SYSTEM_PREFIX,
    }
  }
  return { source: 'sdk_default' }
}

/** An empty `--model` or `$KAKAOTALK_DESKTOP_MODEL` counts as unset. */
export function resolveModel(flag: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  return flag || env.KAKAOTALK_DESKTOP_MODEL || DEFAULT_MODEL
}

export function createClient(options: CommonOptions): KakaoTalkDesktopClient {
  const desktop = createDesktop(options)
  const auth = resolveAnthropicAuth()
  // A stuck request must not hold the desktop. Each attempt times out after a minute, and the
  // signal ends the whole call, retries on 429/5xx and their back-off included, after two.
  const anthropic = new Anthropic({ ...auth.clientOptions, timeout: 60_000, maxRetries: 2 })
  const messages: MessagesClient = {
    messages: { create: (params) => anthropic.messages.create(params, { signal: AbortSignal.timeout(120_000) }) },
  }
  const agent = new ComputerAgent(messages, desktop, {
    systemPrefix: auth.systemPrefix,
    model: resolveModel(options.model),
    maxSteps: parsePositiveInt(options.maxSteps, 20, '--max-steps'),
    onAction: options.verbose
      ? (name, input) => process.stderr.write(`[action] ${name} ${JSON.stringify(input)}\n`)
      : undefined,
  })
  return new KakaoTalkDesktopClient(agent, desktop)
}

export function reportUsage(client: KakaoTalkDesktopClient, verbose?: boolean): void {
  if (verbose) process.stderr.write(`[usage] ${JSON.stringify(client.usage)}\n`)
}

export function withUsage<T>(client: KakaoTalkDesktopClient, data: T, verbose?: boolean): T {
  reportUsage(client, verbose)
  return data
}
