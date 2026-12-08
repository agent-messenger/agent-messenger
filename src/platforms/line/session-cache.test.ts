import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { FileStorage } from '@/vendor/linejs/base/storage/mod.js'

import { cacheTtlMs, SessionCache } from './session-cache'

const HOUR = 60 * 60 * 1000
const originalTtl = process.env.AGENT_LINE_CACHE_TTL_SECONDS
let dir: string
let path: string

beforeEach(() => {
  delete process.env.AGENT_LINE_CACHE_TTL_SECONDS
  dir = mkdtempSync(join(tmpdir(), 'line-session-cache-'))
  path = join(dir, 'u1.cache.json')
})

afterEach(() => {
  if (originalTtl === undefined) delete process.env.AGENT_LINE_CACHE_TTL_SECONDS
  else process.env.AGENT_LINE_CACHE_TTL_SECONDS = originalTtl
  rmSync(dir, { recursive: true, force: true })
})

describe('SessionCache', () => {
  it('returns a value written less than the TTL ago', () => {
    const cache = new SessionCache(path, 'auth-a')
    cache.write('profile', { mid: 'u1' }, { now: 1_000 })

    expect(cache.read('profile', 1_000 + HOUR - 1)).toEqual({ mid: 'u1' })
    expect(cache.read('profile', 1_000 + HOUR)).toBeUndefined()
  })

  it('honours an earlier explicit expiry', () => {
    const cache = new SessionCache(path, 'auth-a')
    cache.write('channelToken:1', 'tok', { now: 1_000, expiresAt: 5_000 })

    expect(cache.read('channelToken:1', 4_999)).toBe('tok')
    expect(cache.read('channelToken:1', 5_000)).toBeUndefined()
  })

  it('never returns entries written under another auth token', () => {
    new SessionCache(path, 'auth-a').write('channelToken:1', 'tok-a')

    expect(new SessionCache(path, 'auth-b').read('channelToken:1')).toBeUndefined()
    expect(new SessionCache(path, 'auth-a').read('channelToken:1')).toBe('tok-a')
  })

  it('treats malformed files and entries of the wrong type as a miss', () => {
    const cache = new SessionCache(path, 'auth-a')

    writeFileSync(path, 'not-json')
    expect(cache.read('profile')).toBeUndefined()
    writeFileSync(path, 'null')
    expect(cache.read('profile')).toBeUndefined()
    writeFileSync(path, JSON.stringify({ profile: null, other: 'string', partial: { value: 1 } }))
    expect(cache.read('profile')).toBeUndefined()
    expect(cache.read('other')).toBeUndefined()
    expect(cache.read('partial')).toBeUndefined()
  })

  it('writes nothing and reads nothing with AGENT_LINE_CACHE_TTL_SECONDS=0', () => {
    process.env.AGENT_LINE_CACHE_TTL_SECONDS = '0'
    const cache = new SessionCache(path, 'auth-a')

    cache.write('profile', { mid: 'u1' })

    expect(cacheTtlMs()).toBe(0)
    expect(existsSync(path)).toBe(false)
    expect(cache.read('profile')).toBeUndefined()
  })

  it('reads the TTL from AGENT_LINE_CACHE_TTL_SECONDS', () => {
    expect(cacheTtlMs()).toBe(HOUR)
    process.env.AGENT_LINE_CACHE_TTL_SECONDS = '600'
    expect(cacheTtlMs()).toBe(600_000)
    process.env.AGENT_LINE_CACHE_TTL_SECONDS = 'garbage'
    expect(cacheTtlMs()).toBe(HOUR)
  })

  it.skipIf(process.platform === 'win32')('creates the cache file owner-only', () => {
    new SessionCache(path, 'auth-a').write('channelToken:1', 'tok')

    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it.skipIf(process.platform === 'win32')('replaces a pre-existing world-readable file with an owner-only one', () => {
    writeFileSync(path, '{}', { mode: 0o644 })

    new SessionCache(path, 'auth-a').write('channelToken:1', 'tok')

    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('never touches the vendored account state file', async () => {
    // given: the vendor state file and the cache are written in an interleaved order
    const statePath = join(dir, 'u1.json')
    const state = new FileStorage(statePath)
    const cache = new SessionCache(path, 'auth-a')

    // when
    const stateWrite = state.set('reqseq', '{"talk":7}')
    cache.write('profile', { mid: 'u1' })
    await stateWrite
    cache.write('channelToken:1', 'tok')

    // then
    expect(JSON.parse(readFileSync(statePath, 'utf8'))).toEqual({ reqseq: '{"talk":7}' })
    expect(cache.read('profile')).toEqual({ mid: 'u1' })
    expect(cache.read('channelToken:1')).toBe('tok')
  })

  it('warns instead of throwing when a write fails, and leaves no temp file', () => {
    // given: the cache path is a non-empty directory, so the final rename fails
    mkdirSync(join(path, 'occupied'), { recursive: true })
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    try {
      // when
      new SessionCache(path, 'auth-a').write('profile', { mid: 'u1' })

      // then
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not write session cache'))
      expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([])
    } finally {
      stderr.mockRestore()
    }
  })

  it('still only warns when removing the temp file also fails', () => {
    // given: the final rename fails and so does the temp-file cleanup
    mkdirSync(join(path, 'occupied'), { recursive: true })
    const stderr = spyOn(process.stderr, 'write').mockImplementation(() => true)
    const rm = spyOn(fs, 'rmSync').mockImplementation(() => {
      throw new Error('EPERM: cleanup denied')
    })
    try {
      // when
      expect(() => new SessionCache(path, 'auth-a').write('profile', { mid: 'u1' })).not.toThrow()

      // then
      expect(rm).toHaveBeenCalledWith(expect.stringMatching(/\.tmp$/), { force: true })
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining('could not write session cache'))
    } finally {
      rm.mockRestore()
      stderr.mockRestore()
    }
  })

  it('clear() removes the cache file', () => {
    const cache = new SessionCache(path, 'auth-a')
    cache.write('profile', { mid: 'u1' })

    cache.clear()

    expect(existsSync(path)).toBe(false)
  })
})
