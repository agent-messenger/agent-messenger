import { describe, expect, it } from 'bun:test'

import { DEFAULT_MODEL } from '../computer-agent'
import { CLAUDE_CODE_SYSTEM_PREFIX, OAUTH_BETA, resolveAnthropicAuth, resolveDisplay, resolveModel } from './shared'

describe('resolveAnthropicAuth', () => {
  it('prefers ANTHROPIC_API_KEY and leaves resolution to the SDK', () => {
    expect(resolveAnthropicAuth({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_OAUTH_TOKEN: 't' })).toEqual({
      source: 'api_key',
    })
  })

  it('sends a Claude Code OAuth token as Bearer with the beta header and identity line', () => {
    const auth = resolveAnthropicAuth({ CLAUDE_CODE_OAUTH_TOKEN: ' tok \n' })
    expect(auth.source).toBe('claude_code_oauth')
    expect(auth.clientOptions).toEqual({
      apiKey: null,
      authToken: 'tok',
      defaultHeaders: { 'anthropic-beta': OAUTH_BETA },
    })
    expect(auth.systemPrefix).toBe(CLAUDE_CODE_SYSTEM_PREFIX)
  })

  it('falls back to the SDK default resolution', () => {
    expect(resolveAnthropicAuth({})).toEqual({ source: 'sdk_default' })
  })
})

describe('resolveDisplay', () => {
  it('never falls back to the desktop session in $DISPLAY', () => {
    expect(resolveDisplay(undefined, { DISPLAY: ':0' })).toBe(':99')
    expect(resolveDisplay(undefined, { DISPLAY: ':0', KAKAOTALK_DESKTOP_DISPLAY: ':5' })).toBe(':5')
    expect(resolveDisplay(':7', { KAKAOTALK_DESKTOP_DISPLAY: ':5' })).toBe(':7')
  })
})

describe('resolveModel', () => {
  it('treats an empty $KAKAOTALK_DESKTOP_MODEL as unset', () => {
    expect(resolveModel(undefined, { KAKAOTALK_DESKTOP_MODEL: '' })).toBe(DEFAULT_MODEL)
    expect(resolveModel(undefined, { KAKAOTALK_DESKTOP_MODEL: 'claude-x' })).toBe('claude-x')
    expect(resolveModel('claude-y', { KAKAOTALK_DESKTOP_MODEL: 'claude-x' })).toBe('claude-y')
  })
})
