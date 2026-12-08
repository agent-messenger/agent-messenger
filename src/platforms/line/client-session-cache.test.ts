import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_DIR_ENV_VAR } from '@/shared/utils/config-dir'

import { LineClient } from './client'
import { SessionCache } from './session-cache'
import type { LineAccountCredentials } from './types'

const MID = 'uSelf'
const CREDS: LineAccountCredentials = {
  account_id: MID,
  auth_token: 'auth-token',
  device: 'ANDROIDSECONDARY',
  created_at: '2023-11-14T22:13:20.000Z',
  updated_at: '2023-11-14T22:13:20.000Z',
}
const SELF_KEY = JSON.stringify({ keyId: 1, privKey: 'priv', pubKey: 'pub', e2eeVersion: 1 })
const TIMELINE = '1341209850'
const ALBUM = '1375220249'

let configDir: string
const originalConfigDir = process.env[CONFIG_DIR_ENV_VAR]
const originalTtl = process.env.AGENT_LINE_CACHE_TTL_SECONDS
const originalFetch = globalThis.fetch
let fetchCalls: string[]

function storageDir(): string {
  const dir = join(configDir, 'line-storage')
  mkdirSync(dir, { recursive: true })
  return dir
}

function cacheFor(mid: string, authToken: string): SessionCache {
  return new SessionCache(join(storageDir(), `${mid}.cache.json`), authToken)
}

function writeAccountState(entries: Record<string, string>) {
  writeFileSync(join(storageDir(), `${MID}.json`), JSON.stringify(entries))
}

function memStore(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial }
  return {
    get: async (k: string) => data[k],
    set: async (k: string, v: unknown) => void (data[k] = v),
  }
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'line-cache-'))
  process.env[CONFIG_DIR_ENV_VAR] = configDir
  delete process.env.AGENT_LINE_CACHE_TTL_SECONDS
  fetchCalls = []
  globalThis.fetch = mock(async (url: string | URL | Request) => {
    fetchCalls.push(String(url))
    throw new Error('network disabled in test')
  }) as unknown as typeof fetch
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalConfigDir === undefined) delete process.env[CONFIG_DIR_ENV_VAR]
  else process.env[CONFIG_DIR_ENV_VAR] = originalConfigDir
  if (originalTtl === undefined) delete process.env.AGENT_LINE_CACHE_TTL_SECONDS
  else process.env.AGENT_LINE_CACHE_TTL_SECONDS = originalTtl
  rmSync(configDir, { recursive: true, force: true })
})

describe('login() with a cached session', () => {
  it('restores the session from the cached profile without any network call', async () => {
    // given: a profile cached for this token within the TTL and the self E2EE key already stored
    cacheFor(MID, CREDS.auth_token).write('profile', { mid: MID, displayName: 'Me' })
    writeAccountState({ [`e2eeKeys:${MID}`]: SELF_KEY })

    // when
    const client = await new LineClient().login(CREDS)

    // then: neither getProfile nor getE2EEPublicKeys hit the network
    expect(fetchCalls).toEqual([])
    const base = (client as any).client.base
    expect(base.profile.mid).toBe(MID)
    expect(base.authToken).toBe('auth-token')
  })

  it('does not reuse a cached profile that belongs to another account', async () => {
    cacheFor(MID, CREDS.auth_token).write('profile', { mid: 'uOther' })
    writeAccountState({ [`e2eeKeys:${MID}`]: SELF_KEY })

    // falls back to a real token login, which needs the network
    await expect(new LineClient().login(CREDS)).rejects.toMatchObject({ code: 'login_failed' })
    expect(fetchCalls.length).toBeGreaterThan(0)
  })

  it('does not reuse a profile cached under a different auth token', async () => {
    cacheFor(MID, 'previous-auth-token').write('profile', { mid: MID })
    writeAccountState({ [`e2eeKeys:${MID}`]: SELF_KEY })

    await expect(new LineClient().login(CREDS)).rejects.toMatchObject({ code: 'login_failed' })
    expect(fetchCalls.length).toBeGreaterThan(0)
  })

  it('does not reuse an expired cached profile', async () => {
    cacheFor(MID, CREDS.auth_token).write('profile', { mid: MID }, { now: Date.now() - 2 * 60 * 60 * 1000 })
    writeAccountState({ [`e2eeKeys:${MID}`]: SELF_KEY })

    await expect(new LineClient().login(CREDS)).rejects.toMatchObject({ code: 'login_failed' })
    expect(fetchCalls.length).toBeGreaterThan(0)
  })
})

describe('repairSelfE2EEKey()', () => {
  it('skips getE2EEPublicKeys when the MID-addressed key already exists', async () => {
    const getE2EEPublicKeys = mock(async () => [])
    const fake = { base: { storage: memStore({ [`e2eeKeys:${MID}`]: SELF_KEY }), talk: { getE2EEPublicKeys } } }

    await (new LineClient() as any).repairSelfE2EEKey(fake, MID)

    expect(getE2EEPublicKeys).not.toHaveBeenCalled()
  })

  it('still asks the server when the key is missing', async () => {
    const getE2EEPublicKeys = mock(async () => [])
    const fake = { base: { storage: memStore(), talk: { getE2EEPublicKeys } } }

    await (new LineClient() as any).repairSelfE2EEKey(fake, MID)

    expect(getE2EEPublicKeys).toHaveBeenCalledTimes(1)
  })
})

describe('channel token cache', () => {
  function session(
    respond: (headers: Record<string, string>) => Response,
    opts?: { mid?: string; authToken?: string; expiration?: number },
  ) {
    const mid = opts?.mid ?? MID
    const approve = mock(async ({ channelId }: { channelId: string }) => ({
      channelAccessToken: `fresh-${mid}-${channelId}-${approve.mock.calls.length}`,
      ...(opts?.expiration && { expiration: opts.expiration }),
    }))
    const seenTokens: string[] = []
    const base = {
      authToken: opts?.authToken ?? CREDS.auth_token,
      profile: { mid },
      request: { endpoint: 'legy.line-apps.com', userAgent: 'ua', systemType: 'sys', getHeader: () => ({}) },
      channel: { approveChannelAndIssueChannelToken: approve },
      fetch: mock(async (_url: string, init: { headers: Record<string, string> }) => {
        seenTokens.push(init.headers['x-line-channeltoken'])
        return respond(init.headers)
      }),
    }
    return { base, approve, seenTokens }
  }

  function clientFor(base: unknown): LineClient {
    const client = new LineClient()
    ;(client as any).client = { base }
    return client
  }

  const ok = () => new Response(JSON.stringify({ code: 0, result: { items: [] } }))

  it('issues the timeline token once and reuses it from disk in the next session', async () => {
    const first = session(ok)
    await clientFor(first.base).getAlbums('cRoom')
    const second = session(ok)
    await clientFor(second.base).getAlbums('cRoom')

    expect(first.approve).toHaveBeenCalledTimes(1)
    expect(second.approve).not.toHaveBeenCalled()
    expect(second.seenTokens).toEqual(first.seenTokens)
  })

  it('does not share tokens between separate clients of different accounts', async () => {
    const alice = session(ok, { mid: 'uAlice', authToken: 'auth-alice' })
    const bob = session(ok, { mid: 'uBob', authToken: 'auth-bob' })

    await clientFor(alice.base).getAlbums('cRoom')
    await clientFor(bob.base).getAlbums('cRoom')

    expect(bob.approve).toHaveBeenCalledTimes(1)
    expect(bob.seenTokens[0]).not.toBe(alice.seenTokens[0])
  })

  it('does not carry in-memory tokens across two logins on one client', async () => {
    const first = session(ok, { mid: 'uAlice', authToken: 'auth-alice' })
    const second = session(ok, { mid: 'uBob', authToken: 'auth-bob' })
    const client = clientFor(first.base)
    await client.getAlbums('cRoom')

    ;(client as any).client = { base: second.base }
    await client.getAlbums('cRoom')

    expect(second.approve).toHaveBeenCalledTimes(1)
    expect(second.seenTokens).toEqual([`fresh-uBob-${TIMELINE}-1`])
  })

  it('re-issues a token held in memory once its server expiry passes', async () => {
    // given: a token that expires one minute after issue, on a long-lived client
    const now = spyOn(Date, 'now').mockReturnValue(1_700_000_000_000)
    try {
      const { base, approve } = session(ok, { expiration: 1_700_000_060 })
      const client = clientFor(base)
      await client.getAlbums('cRoom')
      await client.getAlbums('cRoom')
      expect(approve).toHaveBeenCalledTimes(1)

      // when: the clock crosses the expiry
      now.mockReturnValue(1_700_000_060_000)
      await client.getAlbums('cRoom')

      // then
      expect(approve).toHaveBeenCalledTimes(2)
    } finally {
      now.mockRestore()
    }
  })

  it('re-issues once and retries when the gateway rejects a cached token with an auth code', async () => {
    cacheFor(MID, CREDS.auth_token).write(`channelToken:${TIMELINE}`, { token: 'stale-token' })
    const { base, approve, seenTokens } = session((headers) =>
      headers['x-line-channeltoken'] === 'stale-token'
        ? new Response(JSON.stringify({ code: 401, message: 'invalid token' }))
        : ok(),
    )

    const albums = await clientFor(base).getAlbums('cRoom')

    expect(albums).toEqual([])
    expect(seenTokens).toEqual(['stale-token', `fresh-${MID}-${TIMELINE}-1`])
    expect(approve).toHaveBeenCalledTimes(1)
    expect(cacheFor(MID, CREDS.auth_token).read(`channelToken:${TIMELINE}`)).toEqual({
      token: `fresh-${MID}-${TIMELINE}-1`,
    })
  })

  it('re-issues once when a cached token gets an empty HTTP 401', async () => {
    cacheFor(MID, CREDS.auth_token).write(`channelToken:${TIMELINE}`, { token: 'stale-token' })
    const { base, seenTokens } = session((headers) =>
      headers['x-line-channeltoken'] === 'stale-token' ? new Response('', { status: 401 }) : ok(),
    )

    await clientFor(base).getAlbums('cRoom')

    expect(seenTokens).toEqual(['stale-token', `fresh-${MID}-${TIMELINE}-1`])
  })

  it('does not re-issue a cached token for an unrelated gateway error', async () => {
    cacheFor(MID, CREDS.auth_token).write(`channelToken:${TIMELINE}`, { token: 'cached-token' })
    const { base, approve } = session(() => new Response(JSON.stringify({ code: 500, message: 'temporary error' })))

    await expect(clientFor(base).getAlbums('cRoom')).rejects.toMatchObject({ code: 'timeline_request_failed' })
    expect(approve).not.toHaveBeenCalled()
  })

  it('does not retry when a freshly issued token is rejected', async () => {
    const { base, approve } = session(() => new Response('', { status: 401 }))

    await expect(clientFor(base).getAlbums('cRoom')).rejects.toMatchObject({ code: 'channel_token_rejected' })
    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('shares one replacement when concurrent requests reject the same cached token', async () => {
    cacheFor(MID, CREDS.auth_token).write(`channelToken:${ALBUM}`, { token: 'stale-album' })
    const { base, approve } = session((headers) =>
      headers['x-line-channeltoken'] === 'stale-album'
        ? new Response('', { status: 401 })
        : new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }),
    )
    const client = clientFor(base)

    await Promise.all([
      client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1'),
      client.downloadAlbumPhoto('cRoom', 'a1', 'obj.2'),
    ])

    expect(approve).toHaveBeenCalledTimes(1)
  })

  it('still succeeds when the cache file cannot be written', async () => {
    // given: the cache path is occupied by a directory, so every write fails
    mkdirSync(join(storageDir(), `${MID}.cache.json`, 'occupied'), { recursive: true })
    spyOn(process.stderr, 'write').mockImplementation(() => true)
    const { base, approve } = session(ok)

    // when
    const albums = await clientFor(base).getAlbums('cRoom')

    // then
    expect(albums).toEqual([])
    expect(approve).toHaveBeenCalledTimes(1)
    expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('could not write session cache'))
  })

  it('re-issues the album token once when a cached one gets HTTP 401', async () => {
    cacheFor(MID, CREDS.auth_token).write(`channelToken:${ALBUM}`, { token: 'stale-album' })
    const { base, seenTokens } = session((headers) =>
      headers['x-line-channeltoken'] === 'stale-album'
        ? new Response('', { status: 401 })
        : new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }),
    )

    const photo = await clientFor(base).downloadAlbumPhoto('cRoom', 'a1', 'obj.1')

    expect(seenTokens).toEqual(['stale-album', `fresh-${MID}-${ALBUM}-1`])
    expect(photo.contentType).toBe('image/jpeg')
  })
})
