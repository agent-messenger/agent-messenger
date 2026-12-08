import { afterAll, describe, expect, it, spyOn } from 'bun:test'
import { rmSync } from 'node:fs'
import { mkdir, open, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { WriteCommittedError } from './atomic-file'
import { KakaoCredentialManager } from './credential-manager'
import type { KakaoAccountCredentials } from './types'

const testDirs: string[] = []

function setup(lockTimeoutMs?: number): KakaoCredentialManager {
  const testConfigDir = join(import.meta.dir, `.test-kakao-config-${Date.now()}-${Math.random().toString(36).slice(2)}`)
  testDirs.push(testConfigDir)
  return new KakaoCredentialManager(testConfigDir, lockTimeoutMs)
}

function makeAccount(overrides?: Partial<KakaoAccountCredentials>): KakaoAccountCredentials {
  return {
    account_id: 'test-account',
    oauth_token: 'oauth-token-123',
    user_id: 'user-123',
    refresh_token: 'refresh-token-123',
    device_uuid: 'device-uuid-123',
    device_type: 'tablet',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...overrides,
  }
}

afterAll(() => {
  for (const dir of testDirs) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('KakaoCredentialManager', () => {
  describe('load', () => {
    it('returns default config when file does not exist', async () => {
      const manager = setup()
      const config = await manager.load()

      expect(config).toEqual({ current_account: null, accounts: {} })
    })
  })

  describe('save/load round-trip', () => {
    it('creates file and can be re-read via load', async () => {
      const manager = setup()
      const account = makeAccount()
      const config = {
        current_account: 'test-account',
        accounts: {
          'test-account': account,
        },
      }

      await manager.save(config)
      const loaded = await manager.load()

      expect(loaded).toEqual(config)
    })

    it('keeps the existing credential file when a partial write fails', async () => {
      const manager = setup()
      const configDir = testDirs[testDirs.length - 1]!
      const credentialsPath = join(configDir, 'kakaotalk-credentials.json')
      await manager.setAccount(makeAccount())
      const before = await readFile(credentialsPath, 'utf-8')

      const probePath = join(configDir, '.file-handle-probe')
      const probe = await open(probePath, 'w')
      await probe.close()
      await rm(probePath)
      const fileHandlePrototype = Object.getPrototypeOf(probe) as typeof probe
      const originalWriteFile = fileHandlePrototype.writeFile
      const writeSpy = spyOn(fileHandlePrototype, 'writeFile').mockImplementationOnce(async function (data) {
        const content = typeof data === 'string' ? data : data.toString()
        await originalWriteFile.call(this, content.slice(0, 12))
        throw Object.assign(new Error('injected partial write failure'), { code: 'EIO' })
      })

      try {
        await expect(
          manager.setAccount(makeAccount({ account_id: 'second-account', oauth_token: 'rotated' })),
        ).rejects.toMatchObject({ code: 'EIO' })
      } finally {
        writeSpy.mockRestore()
      }

      expect(await readFile(credentialsPath, 'utf-8')).toBe(before)
      expect(await readdir(configDir)).toEqual(['kakaotalk-credentials.json'])
    })
  })

  describe('getAccount', () => {
    it('returns null when no accounts exist', async () => {
      const manager = setup()
      const account = await manager.getAccount()

      expect(account).toBeNull()
    })

    it('returns null for nonexistent account ID', async () => {
      const manager = setup()
      const account = await manager.getAccount('nonexistent')

      expect(account).toBeNull()
    })

    it('returns account by explicit ID', async () => {
      const manager = setup()
      const account = makeAccount()

      await manager.setAccount(account)
      const retrieved = await manager.getAccount('test-account')

      expect(retrieved).toEqual(account)
    })

    it('returns current account when no ID given', async () => {
      const manager = setup()
      const account = makeAccount()

      await manager.setAccount(account)
      const current = await manager.getAccount()

      expect(current).toEqual(account)
    })
  })

  describe('setAccount', () => {
    it('stores account and auto-sets current_account if null', async () => {
      const manager = setup()
      const account = makeAccount()

      await manager.setAccount(account)
      const config = await manager.load()

      expect(config.current_account).toBe('test-account')
      expect(config.accounts['test-account']).toEqual(account)
    })

    it('keeps every account when mutations run concurrently', async () => {
      const manager = setup()
      const ids = Array.from({ length: 8 }, (_, index) => `account-${index}`)

      await Promise.all(ids.map((id) => manager.setAccount(makeAccount({ account_id: id }))))

      const config = await manager.load()
      expect(Object.keys(config.accounts).sort()).toEqual(ids)
    })

    it('leaves an abandoned lock in place instead of letting contenders delete it', async () => {
      // given a lock file left by a process that crashed long ago
      const manager = setup(50)
      const configDir = testDirs[testDirs.length - 1]!
      const lockPath = join(configDir, 'kakaotalk-credentials.lock')
      await mkdir(configDir, { recursive: true })
      await writeFile(lockPath, '')
      const longAgo = new Date(Date.now() - 24 * 60 * 60 * 1000)
      await utimes(lockPath, longAgo, longAgo)

      // when two writers contend for it
      const results = await Promise.allSettled([
        manager.setAccount(makeAccount({ account_id: 'first-account' })),
        manager.save({ current_account: null, accounts: {} }),
      ])

      // then both fail closed and nothing is written
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: { message: expect.stringContaining('Timed out') } })
      }
      expect(await readdir(configDir)).toEqual(['kakaotalk-credentials.lock'])
    })

    it('does NOT override existing current_account', async () => {
      const manager = setup()
      const first = makeAccount({ account_id: 'first-account' })
      const second = makeAccount({ account_id: 'second-account' })

      await manager.setAccount(first)
      await manager.setAccount(second)

      const config = await manager.load()
      expect(config.current_account).toBe('first-account')
    })
  })

  describe('replaceAccountIfUnchanged', () => {
    // Windows skips the directory fsync, so there is no post-rename step to fail.
    it.skipIf(process.platform === 'win32')(
      'keeps WriteCommittedError when the lock cannot be removed after a failed directory fsync',
      async () => {
        // given a stored account, a directory fsync that fails after the rename, and a lock that cannot be removed
        const manager = setup()
        const configDir = testDirs[testDirs.length - 1]!
        const lockPath = join(configDir, 'kakaotalk-credentials.lock')
        const stored = makeAccount()
        const rotated = { ...stored, oauth_token: 'rotated-token' }
        await manager.setAccount(stored)

        const probe = await open(join(configDir, '.probe'), 'w')
        await probe.close()
        await rm(join(configDir, '.probe'))
        const fileHandlePrototype = Object.getPrototypeOf(probe) as typeof probe
        const originalSync = fileHandlePrototype.sync
        const syncSpy = spyOn(fileHandlePrototype, 'sync').mockImplementation(async function (this: typeof probe) {
          if (!(await this.stat()).isDirectory()) return originalSync.call(this)
          // A non-empty directory in place of the lock file makes rm(lockPath, { force: true }) fail.
          await rm(lockPath)
          await mkdir(join(lockPath, 'blocker'), { recursive: true })
          throw Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' })
        })

        // when the replacement runs
        let rejection: unknown
        try {
          await manager.replaceAccountIfUnchanged(stored, rotated)
        } catch (error) {
          rejection = error
        } finally {
          syncSpy.mockRestore()
        }

        // then the committed-write error survives the cleanup failure
        expect(rejection).toBeInstanceOf(WriteCommittedError)
        expect(await manager.getAccount(stored.account_id)).toEqual(rotated)
      },
    )

    it('replaces the entry when it still holds the expected credentials', async () => {
      const manager = setup()
      const stored = makeAccount()
      const rotated = { ...stored, oauth_token: 'rotated-token', refresh_token: 'rotated-refresh' }
      await manager.setAccount(stored)

      expect(await manager.replaceAccountIfUnchanged(stored, rotated)).toBe(true)
      expect(await manager.getAccount(stored.account_id)).toEqual(rotated)
    })

    it('does not recreate an account that was removed', async () => {
      const manager = setup()
      const stored = makeAccount()
      await manager.setAccount(stored)
      await manager.removeAccount(stored.account_id)

      expect(await manager.replaceAccountIfUnchanged(stored, { ...stored, oauth_token: 'rotated-token' })).toBe(false)
      expect(await manager.load()).toEqual({ current_account: null, accounts: {} })
    })

    it('does not overwrite credentials from a newer login', async () => {
      const manager = setup()
      const stored = makeAccount()
      const newerLogin = makeAccount({ oauth_token: 'login-token', refresh_token: 'login-refresh' })
      await manager.setAccount(stored)
      await manager.setAccount(newerLogin)

      expect(await manager.replaceAccountIfUnchanged(stored, { ...stored, oauth_token: 'rotated-token' })).toBe(false)
      expect(await manager.getAccount(stored.account_id)).toEqual(newerLogin)
    })
  })

  describe('listAccounts', () => {
    it('returns empty array for empty config', async () => {
      const manager = setup()
      const accounts = await manager.listAccounts()

      expect(accounts).toEqual([])
    })

    it('returns all accounts with correct is_current flag', async () => {
      const manager = setup()
      const first = makeAccount({ account_id: 'first-account' })
      const second = makeAccount({ account_id: 'second-account' })

      await manager.setAccount(first)
      await manager.setAccount(second)

      const accounts = await manager.listAccounts()

      expect(accounts).toHaveLength(2)
      const firstResult = accounts.find((a) => a.account_id === 'first-account')
      const secondResult = accounts.find((a) => a.account_id === 'second-account')
      expect(firstResult?.is_current).toBe(true)
      expect(secondResult?.is_current).toBe(false)
    })
  })

  describe('setCurrentAccount', () => {
    it('switches active account', async () => {
      const manager = setup()
      const first = makeAccount({ account_id: 'first-account' })
      const second = makeAccount({ account_id: 'second-account' })

      await manager.setAccount(first)
      await manager.setAccount(second)
      await manager.setCurrentAccount('second-account')

      const current = await manager.getAccount()
      expect(current?.account_id).toBe('second-account')
    })
  })

  describe('removeAccount', () => {
    it('removes and rotates current to next available', async () => {
      const manager = setup()
      const first = makeAccount({ account_id: 'first-account' })
      const second = makeAccount({ account_id: 'second-account' })

      await manager.setAccount(first)
      await manager.setAccount(second)
      await manager.removeAccount('first-account')

      const accounts = await manager.listAccounts()
      expect(accounts).toHaveLength(1)
      expect(accounts[0]?.account_id).toBe('second-account')

      const current = await manager.getAccount()
      expect(current?.account_id).toBe('second-account')
    })

    it('handles removing non-current account', async () => {
      const manager = setup()
      const first = makeAccount({ account_id: 'first-account' })
      const second = makeAccount({ account_id: 'second-account' })

      await manager.setAccount(first)
      await manager.setAccount(second)
      await manager.removeAccount('second-account')

      const accounts = await manager.listAccounts()
      expect(accounts).toHaveLength(1)
      expect(accounts[0]?.account_id).toBe('first-account')

      // current_account should still be first-account
      const config = await manager.load()
      expect(config.current_account).toBe('first-account')
    })
  })

  describe('savePendingLogin/loadPendingLogin/clearPendingLogin', () => {
    it('handles full save, load, and clear lifecycle', async () => {
      const manager = setup()
      const state = {
        device_uuid: 'uuid-abc',
        device_type: 'tablet' as const,
        email: 'user@example.com',
        created_at: new Date().toISOString(),
      }

      // given nothing saved
      const initial = await manager.loadPendingLogin()
      expect(initial).toBeNull()

      // when saved
      await manager.savePendingLogin(state)
      const loaded = await manager.loadPendingLogin()
      expect(loaded).toEqual(state)

      // when cleared
      await manager.clearPendingLogin()
      const afterClear = await manager.loadPendingLogin()
      expect(afterClear).toBeNull()
    })
  })
})
