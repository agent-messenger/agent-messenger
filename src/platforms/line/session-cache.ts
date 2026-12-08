// Short-lived cache for per-session lookups (own profile, channel tokens). Every CLI
// command opens a fresh session; without this, each one re-fetches the same profile and
// re-issues the same channel tokens, which adds avoidable traffic on a real user account.
//
// It lives in its own per-account file, not the vendored FileStorage state file:
// - channel tokens are credentials, so the file is owner-only (0600) like the
//   credentials file;
// - FileStorage rewrites its whole JSON on every set, so a cache fill there could clobber
//   a concurrent reqseq/E2EE-key update. Here every write is a temp file + rename, and a
//   lost race only drops a disposable entry.
// Entries are bound to a fingerprint of the auth token that produced them, so a new
// login (or a different account's token) never reads them.

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'

import { warn } from '@/shared/utils/stderr'

interface CacheEntry<T> {
  value: T
  cached_at: number
  expires_at?: number
  token: string
}

const DEFAULT_TTL_SECONDS = 60 * 60

// AGENT_LINE_CACHE_TTL_SECONDS overrides the default of one hour; 0 disables caching.
export function cacheTtlMs(): number {
  const raw = process.env.AGENT_LINE_CACHE_TTL_SECONDS
  if (raw === undefined || raw.trim() === '') return DEFAULT_TTL_SECONDS * 1000
  const seconds = Number(raw)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : DEFAULT_TTL_SECONDS * 1000
}

export class SessionCache {
  private readonly token: string

  constructor(
    private readonly path: string,
    authToken: string,
  ) {
    this.token = createHash('sha256').update(authToken).digest('hex').slice(0, 32)
  }

  read<T>(key: string, now = Date.now()): T | undefined {
    const ttl = cacheTtlMs()
    if (ttl === 0) return undefined
    const entry = this.readAll()[key] as Partial<CacheEntry<T>> | null | undefined
    if (!entry || typeof entry !== 'object') return undefined
    if (entry.token !== this.token || typeof entry.cached_at !== 'number' || entry.value === undefined) return undefined
    if (now - entry.cached_at >= ttl) return undefined
    if (typeof entry.expires_at === 'number' && now >= entry.expires_at) return undefined
    return entry.value
  }

  write<T>(key: string, value: T, options?: { now?: number; expiresAt?: number }): void {
    if (cacheTtlMs() === 0) return
    const entry: CacheEntry<T> = {
      value,
      cached_at: options?.now ?? Date.now(),
      ...(options?.expiresAt && { expires_at: options.expiresAt }),
      token: this.token,
    }
    const tmp = `${this.path}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ ...this.readAll(), [key]: entry }), { mode: 0o600 })
      renameSync(tmp, this.path)
    } catch (error) {
      // The cache is disposable: a read-only dir or full disk must not fail the login or
      // token issuance that produced the value.
      try {
        rmSync(tmp, { force: true })
      } catch {}
      warn(`[line] could not write session cache: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  clear(): void {
    rmSync(this.path, { force: true })
  }

  private readAll(): Record<string, unknown> {
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(this.path, 'utf8'))
    } catch {
      return {}
    }
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {}
  }
}
