import { afterEach, beforeEach, describe, expect, mock, spyOn, it } from 'bun:test'
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { spawn } from 'bun'

// Captured before mock.module replaces the module, so race tests can run against a real store.
const { KakaoCredentialManager: RealCredentialManager } = await import('../credential-manager')

const originalConsoleLog = console.log

const mockLoad = mock(() => Promise.resolve({ current_account: null, accounts: {} }))
const mockGetAccount = mock(() => Promise.resolve(null))
const mockListAccounts = mock(() => Promise.resolve([]))
const mockSetAccount = mock(() => Promise.resolve())
const mockReplaceAccountIfUnchanged = mock(() => Promise.resolve(true))
const mockSetCurrentAccount = mock(() => Promise.resolve())
const mockRemoveAccount = mock(() => Promise.resolve())
const mockLoadPendingLogin = mock(() => Promise.resolve(null))

mock.module('../credential-manager', () => ({
  CredentialManager: class {
    load = mockLoad
    getAccount = mockGetAccount
    listAccounts = mockListAccounts
    setAccount = mockSetAccount
    replaceAccountIfUnchanged = mockReplaceAccountIfUnchanged
    setCurrentAccount = mockSetCurrentAccount
    removeAccount = mockRemoveAccount
    loadPendingLogin = mockLoadPendingLogin
  },
  KakaoCredentialManager: class {
    load = mockLoad
    getAccount = mockGetAccount
    listAccounts = mockListAccounts
    setAccount = mockSetAccount
    replaceAccountIfUnchanged = mockReplaceAccountIfUnchanged
    setCurrentAccount = mockSetCurrentAccount
    removeAccount = mockRemoveAccount
    loadPendingLogin = mockLoadPendingLogin
  },
  CREDENTIALS_LOCK_TIMEOUT: 'credentials_lock_timeout',
}))

import { authCommand } from './auth'

describe('auth commands', () => {
  let consoleLogSpy: ReturnType<typeof mock>
  let processExitSpy: ReturnType<typeof spyOn>

  beforeEach(() => {
    mockLoad.mockReset()
    mockGetAccount.mockReset()
    mockListAccounts.mockReset()
    mockSetAccount.mockReset()
    mockReplaceAccountIfUnchanged.mockReset()
    mockSetCurrentAccount.mockReset()
    mockRemoveAccount.mockReset()
    mockLoadPendingLogin.mockReset()

    mockLoad.mockImplementation(() => Promise.resolve({ current_account: null, accounts: {} }))
    mockGetAccount.mockImplementation(() => Promise.resolve(null))
    mockListAccounts.mockImplementation(() => Promise.resolve([]))
    mockSetAccount.mockImplementation(() => Promise.resolve())
    mockReplaceAccountIfUnchanged.mockImplementation(() => Promise.resolve(true))
    mockSetCurrentAccount.mockImplementation(() => Promise.resolve())
    mockRemoveAccount.mockImplementation(() => Promise.resolve())
    mockLoadPendingLogin.mockImplementation(() => Promise.resolve(null))

    consoleLogSpy = mock((..._args: unknown[]) => {})
    console.log = consoleLogSpy
    processExitSpy = spyOn(process, 'exit').mockImplementation((_code?: number) => {
      throw new Error(`process.exit(${_code})`)
    })
  })

  afterEach(() => {
    console.log = originalConsoleLog
    processExitSpy?.mockRestore()
    process.exitCode = 0
  })

  describe('list', () => {
    it('outputs empty array when no accounts', async () => {
      mockListAccounts.mockImplementation(() => Promise.resolve([]))

      await authCommand.parseAsync(['list'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toEqual([])
    })

    it('outputs accounts list with is_current flag', async () => {
      mockListAccounts.mockImplementation(() =>
        Promise.resolve([
          {
            account_id: 'user-1',
            user_id: 'user-1',
            device_type: 'tablet',
            created_at: '2024-01-01T00:00:00.000Z',
            updated_at: '2024-01-01T00:00:00.000Z',
            is_current: true,
            oauth_token: 'token-1',
            refresh_token: 'refresh-1',
            device_uuid: 'uuid-1',
          },
          {
            account_id: 'user-2',
            user_id: 'user-2',
            device_type: 'pc',
            created_at: '2024-01-02T00:00:00.000Z',
            updated_at: '2024-01-02T00:00:00.000Z',
            is_current: false,
            oauth_token: 'token-2',
            refresh_token: 'refresh-2',
            device_uuid: 'uuid-2',
          },
        ]),
      )

      await authCommand.parseAsync(['list'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toHaveLength(2)
      expect(output[0].account_id).toBe('user-1')
      expect(output[0].is_current).toBe(true)
      expect(output[1].account_id).toBe('user-2')
      expect(output[1].is_current).toBe(false)
    })
  })

  describe('use', () => {
    it('switches to specified account', async () => {
      mockGetAccount.mockImplementation(() =>
        Promise.resolve({
          account_id: 'user-1',
          user_id: 'user-1',
          device_type: 'tablet',
          oauth_token: 'token-1',
          refresh_token: 'refresh-1',
          device_uuid: 'uuid-1',
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        }),
      )

      await authCommand.parseAsync(['use', 'user-1'], { from: 'user' })

      expect(mockSetCurrentAccount).toHaveBeenCalledWith('user-1')
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.success).toBe(true)
      expect(output.account_id).toBe('user-1')
    })

    it('outputs error and exits when account not found', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(null))

      await expect(authCommand.parseAsync(['use', 'nonexistent'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.error).toContain('nonexistent')
    })
  })

  describe('status', () => {
    it('outputs error and exits when no account configured', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(null))

      await expect(authCommand.parseAsync(['status'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.error).toBeDefined()
    })

    it('outputs account info when account exists', async () => {
      mockGetAccount.mockImplementation(() =>
        Promise.resolve({
          account_id: 'user-1',
          user_id: 'user-1',
          device_type: 'tablet',
          oauth_token: 'token-1',
          refresh_token: 'refresh-1',
          device_uuid: 'uuid-1',
          created_at: '2024-01-01T00:00:00.000Z',
          updated_at: '2024-01-01T00:00:00.000Z',
        }),
      )

      await authCommand.parseAsync(['status'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.account_id).toBe('user-1')
      expect(output.user_id).toBe('user-1')
      expect(output.device_type).toBe('tablet')
      expect(output.has_refresh_token).toBe(true)
      expect(output.has_device_uuid).toBe(true)
    })

    it('outputs status for specific --account', async () => {
      mockGetAccount.mockImplementation((id?: string) => {
        if (id === 'user-2') {
          return Promise.resolve({
            account_id: 'user-2',
            user_id: 'user-2',
            device_type: 'pc',
            oauth_token: 'token-2',
            refresh_token: 'refresh-2',
            device_uuid: 'uuid-2',
            created_at: '2024-01-02T00:00:00.000Z',
            updated_at: '2024-01-02T00:00:00.000Z',
          })
        }
        return Promise.resolve(null)
      })

      await authCommand.parseAsync(['status', '--account', 'user-2'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.account_id).toBe('user-2')
      expect(output.device_type).toBe('pc')
    })
  })

  describe('refresh', () => {
    const storedAccount = {
      account_id: 'user-1',
      user_id: 'user-1',
      device_type: 'tablet' as const,
      oauth_token: 'stored-access-token',
      refresh_token: 'stored-refresh-token',
      device_uuid: 'a'.repeat(64),
      auth_method: 'login' as const,
      created_at: '2024-01-01T00:00:00.000Z',
      updated_at: '2024-01-01T00:00:00.000Z',
    }
    let fetchSpy: ReturnType<typeof spyOn>

    function respondWith(body: unknown, status = 200): void {
      fetchSpy.mockImplementation(
        async () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } }),
      )
    }

    function printedOutput(): string {
      return consoleLogSpy.mock.calls.map((call) => String(call[0])).join('\n')
    }

    beforeEach(() => {
      fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(async () => {
        throw new Error('unexpected network call')
      })
    })

    afterEach(() => {
      fetchSpy.mockRestore()
    })

    it('persists the rotated tokens for the current account and prints no token', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      respondWith({
        status: 0,
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expires_in: 509681,
      })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(mockGetAccount).toHaveBeenCalledWith(undefined)
      expect(fetchSpy).toHaveBeenCalledTimes(1)
      const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit]
      expect(JSON.parse(String(init.body))).toMatchObject({
        access_token: 'stored-access-token',
        refresh_token: 'stored-refresh-token',
      })

      expect(mockSetAccount).not.toHaveBeenCalled()
      expect(mockReplaceAccountIfUnchanged).toHaveBeenCalledTimes(1)
      const [expected, saved] = mockReplaceAccountIfUnchanged.mock.calls[0]
      expect(expected).toEqual(storedAccount)
      expect(saved).toEqual({
        ...storedAccount,
        oauth_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        updated_at: expect.any(String),
      })
      expect(saved.updated_at).not.toBe(storedAccount.updated_at)
      expect(mockSetCurrentAccount).not.toHaveBeenCalled()

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toEqual({
        account_id: 'user-1',
        refreshed: true,
        expires_in: 509681,
        updated_at: saved.updated_at,
      })
      for (const token of ['stored-access-token', 'stored-refresh-token', 'new-access-token', 'new-refresh-token']) {
        expect(printedOutput()).not.toContain(token)
      }
    })

    it('refreshes the --account selection, including a pc-slot login account', async () => {
      const pcAccount = { ...storedAccount, account_id: 'user-2', user_id: 'user-2', device_type: 'pc' as const }
      mockGetAccount.mockImplementation((id?: string) => Promise.resolve(id === 'user-2' ? pcAccount : null))
      respondWith({ status: 0, access_token: 'new-access-token' })

      await authCommand.parseAsync(['refresh', '--account', 'user-2'], { from: 'user' })

      expect(mockGetAccount).toHaveBeenCalledWith('user-2')
      expect(mockReplaceAccountIfUnchanged).toHaveBeenCalledWith(pcAccount, {
        ...pcAccount,
        oauth_token: 'new-access-token',
        refresh_token: 'stored-refresh-token',
        updated_at: expect.any(String),
      })
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toMatchObject({ account_id: 'user-2', refreshed: true, expires_in: null })
    })

    it('exits with account_not_found when the account does not exist', async () => {
      await authCommand.parseAsync(['refresh', '--account', 'missing'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('account_not_found')
      expect(output.error).toContain('missing')
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('exits with refresh_token_missing and points to auth login when no refresh token is stored', async () => {
      const { refresh_token: _omitted, ...withoutRefreshToken } = storedAccount
      mockGetAccount.mockImplementation(() => Promise.resolve(withoutRefreshToken))

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_token_missing')
      expect(output.error).toContain('auth login')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockReplaceAccountIfUnchanged).not.toHaveBeenCalled()
    })

    it('exits with refresh_unsupported_auth_method for a desktop-extracted credential', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve({ ...storedAccount, auth_method: 'extract' as const }))

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_unsupported_auth_method')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockReplaceAccountIfUnchanged).not.toHaveBeenCalled()
    })

    it('reports refresh_persist_failed when the rotated tokens cannot be saved', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockReplaceAccountIfUnchanged.mockImplementation(() => Promise.reject(new Error('EIO: injected write failure')))
      respondWith({ status: 0, access_token: 'new-access-token', refresh_token: 'new-refresh-token' })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_persist_failed')
      expect(output.error).toContain('auth login')
      for (const token of ['stored-access-token', 'stored-refresh-token', 'new-access-token', 'new-refresh-token']) {
        expect(printedOutput()).not.toContain(token)
      }
    })

    it('reports credentials_unreadable without quoting the credential file when it cannot be parsed', async () => {
      mockGetAccount.mockImplementation(() =>
        Promise.reject(new SyntaxError('Unexpected token in "{stored-access-token" is not valid JSON')),
      )

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('credentials_unreadable')
      expect(printedOutput()).not.toContain('stored-access-token')
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('reports refresh_failed as JSON for an unexpected error', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockReplaceAccountIfUnchanged.mockImplementation(() => Promise.resolve(true))
      respondWith({ status: 0, access_token: 'new-access-token' })
      consoleLogSpy.mockImplementationOnce(() => {
        throw new Error('stdout closed')
      })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      expect(JSON.parse(consoleLogSpy.mock.calls[1][0])).toEqual({ error: 'stdout closed', code: 'refresh_failed' })
    })

    it('keeps the lock-timeout recovery step when the save cannot take the credential lock', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockReplaceAccountIfUnchanged.mockImplementation(() =>
        Promise.reject(
          Object.assign(
            new Error('Timed out waiting for /tmp/x.lock. Remove it if no other agent-kakaotalk process is running.'),
            {
              code: 'credentials_lock_timeout',
            },
          ),
        ),
      )
      respondWith({ status: 0, access_token: 'new-access-token', refresh_token: 'new-refresh-token' })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_persist_failed')
      expect(output.error).toContain('Remove it if no other agent-kakaotalk process is running')
    })

    it('does not quote credential-file content when the save fails to parse the file', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockReplaceAccountIfUnchanged.mockImplementation(() =>
        Promise.reject(new SyntaxError('Unexpected token in "{stored-refresh-token" is not valid JSON')),
      )
      respondWith({ status: 0, access_token: 'new-access-token', refresh_token: 'new-refresh-token' })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_persist_failed')
      expect(output.error).toContain('invalid JSON')
      for (const token of ['stored-access-token', 'stored-refresh-token', 'new-access-token', 'new-refresh-token']) {
        expect(printedOutput()).not.toContain(token)
      }
    })

    it('reports refresh_account_changed when the account changed while Kakao was answering', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockReplaceAccountIfUnchanged.mockImplementation(() => Promise.resolve(false))
      respondWith({ status: 0, access_token: 'new-access-token', refresh_token: 'new-refresh-token' })

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_account_changed')
      expect(mockSetAccount).not.toHaveBeenCalled()
    })

    describe('racing other credential writes', () => {
      let configDir: string
      let store: InstanceType<typeof RealCredentialManager>
      let fetchStarted: () => void
      let fetchStartedPromise: Promise<void>
      let resolveKakao: (response: Response) => void

      beforeEach(async () => {
        configDir = await mkdtemp(join(tmpdir(), 'kakao-refresh-race-'))
        store = new RealCredentialManager(configDir)
        await store.setAccount(storedAccount)
        mockLoad.mockImplementation(() => store.load())
        mockGetAccount.mockImplementation((id?: string) => store.getAccount(id))
        mockSetAccount.mockImplementation((account) => store.setAccount(account))
        mockRemoveAccount.mockImplementation((id: string) => store.removeAccount(id))
        mockReplaceAccountIfUnchanged.mockImplementation((expected, next) =>
          store.replaceAccountIfUnchanged(expected, next),
        )

        fetchStartedPromise = new Promise((resolve) => {
          fetchStarted = resolve
        })
        const kakaoResponse = new Promise<Response>((resolve) => {
          resolveKakao = resolve
        })
        fetchSpy.mockImplementation(() => {
          fetchStarted()
          return kakaoResponse
        })
      })

      afterEach(async () => {
        await rm(configDir, { recursive: true, force: true })
      })

      async function refreshWhile(
        mutate: () => Promise<unknown>,
        tokens = { access_token: 'new-access-token', refresh_token: 'new-refresh-token' },
      ): Promise<Record<string, unknown>> {
        const refresh = authCommand.parseAsync(['refresh', '--account', storedAccount.account_id], { from: 'user' })
        await fetchStartedPromise
        await mutate()
        consoleLogSpy.mockClear()
        resolveKakao(
          new Response(JSON.stringify({ status: 0, ...tokens }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
        )
        await refresh
        return JSON.parse(consoleLogSpy.mock.calls[0][0])
      }

      it('does not restore an account that logout removed while Kakao was answering', async () => {
        const output = await refreshWhile(() =>
          authCommand.parseAsync(['logout', '--account', storedAccount.account_id], { from: 'user' }),
        )

        expect(await store.load()).toEqual({ current_account: null, accounts: {} })
        expect(output.code).toBe('refresh_account_changed')
        expect(process.exitCode).toBe(1)
      })

      it('keeps the tokens from a login that finished while Kakao was answering', async () => {
        const newerLogin = { ...storedAccount, oauth_token: 'login-access-token', refresh_token: 'login-refresh-token' }

        const output = await refreshWhile(() => store.setAccount(newerLogin))

        expect(await store.getAccount(storedAccount.account_id)).toEqual(newerLogin)
        expect(output.code).toBe('refresh_account_changed')
        expect(process.exitCode).toBe(1)
      })

      it('reports refresh_persist_failed when the write fails before the rename even if Kakao returned the same tokens', async () => {
        const probe = await open(join(configDir, '.probe'), 'w')
        await probe.close()
        const fileHandlePrototype = Object.getPrototypeOf(probe) as typeof probe
        const writeSpy = spyOn(fileHandlePrototype, 'writeFile').mockImplementationOnce(async () => {
          throw Object.assign(new Error('injected write failure'), { code: 'ENOSPC' })
        })

        let output: Record<string, unknown>
        try {
          output = await refreshWhile(async () => {}, {
            access_token: storedAccount.oauth_token,
            refresh_token: storedAccount.refresh_token,
          })
        } finally {
          writeSpy.mockRestore()
        }

        expect(await store.getAccount(storedAccount.account_id)).toEqual(storedAccount)
        expect(output.code).toBe('refresh_persist_failed')
        expect(output.error).toContain('ENOSPC')
        expect(process.exitCode).toBe(1)
      })

      // Windows skips the directory fsync, so there is no post-rename step to fail.
      it.skipIf(process.platform === 'win32')(
        'reports refresh_persist_incomplete when the directory fsync fails after the rename',
        async () => {
          const probe = await open(join(configDir, '.probe'), 'w')
          await probe.close()
          const fileHandlePrototype = Object.getPrototypeOf(probe) as typeof probe
          const originalSync = fileHandlePrototype.sync
          const syncSpy = spyOn(fileHandlePrototype, 'sync').mockImplementation(async function (this: typeof probe) {
            if ((await this.stat()).isDirectory()) {
              throw Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' })
            }
            return originalSync.call(this)
          })

          let output: Record<string, unknown>
          try {
            output = await refreshWhile(async () => {})
          } finally {
            syncSpy.mockRestore()
          }

          expect(await store.getAccount(storedAccount.account_id)).toMatchObject({
            oauth_token: 'new-access-token',
            refresh_token: 'new-refresh-token',
          })
          expect(output.code).toBe('refresh_persist_incomplete')
          expect(output.error).toContain(`auth status --account ${storedAccount.account_id}`)
          expect(process.exitCode).toBe(1)
          expect(JSON.stringify(output)).not.toContain('new-access-token')
        },
      )
    })

    describe('as a subprocess with piped stdout', () => {
      let configDir: string

      beforeEach(async () => {
        configDir = await mkdtemp(join(tmpdir(), 'kakao-refresh-cli-'))
      })

      afterEach(async () => {
        await rm(configDir, { recursive: true, force: true })
      })

      async function runRefresh(): Promise<{ stdout: string; exitCode: number }> {
        const proc = spawn(['bun', 'run', './src/platforms/kakaotalk/cli.ts', 'auth', 'refresh'], {
          cwd: join(import.meta.dir, '../../../..'),
          env: { ...process.env, AGENT_MESSENGER_CONFIG_DIR: configDir },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited])
        return { stdout, exitCode }
      }

      it('prints complete JSON and exits 1 when no account is stored', async () => {
        const { stdout, exitCode } = await runRefresh()

        expect(exitCode).toBe(1)
        expect(JSON.parse(stdout).code).toBe('account_not_found')
      })

      it('prints complete JSON and exits 1 when the credential file is malformed', async () => {
        await writeFile(join(configDir, 'kakaotalk-credentials.json'), '{"accounts": {"oauth_token": "secret-token"')

        const { stdout, exitCode } = await runRefresh()

        expect(exitCode).toBe(1)
        expect(JSON.parse(stdout).code).toBe('credentials_unreadable')
        expect(stdout).not.toContain('secret-token')
      })
    })

    it('surfaces a Kakao rejection code and status, keeps the stored credential, and prints no token', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      respondWith({ status: -950, message: 'rejected' }, 401)

      await authCommand.parseAsync(['refresh'], { from: 'user' })

      expect(processExitSpy).not.toHaveBeenCalled()
      expect(process.exitCode).toBe(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toMatchObject({ code: 'refresh_rejected', server_status: -950, http_status: 401 })
      expect(output.error).toContain('auth login')
      expect(mockReplaceAccountIfUnchanged).not.toHaveBeenCalled()
      for (const token of ['stored-access-token', 'stored-refresh-token']) {
        expect(printedOutput()).not.toContain(token)
      }
    })
  })

  describe('logout', () => {
    it('removes current account and outputs success', async () => {
      mockLoad.mockImplementation(() =>
        Promise.resolve({
          current_account: 'user-1',
          accounts: {
            'user-1': {
              account_id: 'user-1',
              user_id: 'user-1',
              device_type: 'tablet',
              oauth_token: 'token-1',
              refresh_token: 'refresh-1',
              device_uuid: 'uuid-1',
              created_at: '2024-01-01T00:00:00.000Z',
              updated_at: '2024-01-01T00:00:00.000Z',
            },
          },
        }),
      )

      await authCommand.parseAsync(['logout'], { from: 'user' })

      expect(mockRemoveAccount).toHaveBeenCalledWith('user-1')
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.success).toBe(true)
      expect(output.removed).toBe('user-1')
    })

    it('removes specific account with --account flag', async () => {
      mockLoad.mockImplementation(() =>
        Promise.resolve({
          current_account: 'user-1',
          accounts: {
            'user-1': {
              account_id: 'user-1',
              user_id: 'user-1',
              device_type: 'tablet',
              oauth_token: 'token-1',
              refresh_token: 'refresh-1',
              device_uuid: 'uuid-1',
              created_at: '2024-01-01T00:00:00.000Z',
              updated_at: '2024-01-01T00:00:00.000Z',
            },
            'user-2': {
              account_id: 'user-2',
              user_id: 'user-2',
              device_type: 'pc',
              oauth_token: 'token-2',
              refresh_token: 'refresh-2',
              device_uuid: 'uuid-2',
              created_at: '2024-01-02T00:00:00.000Z',
              updated_at: '2024-01-02T00:00:00.000Z',
            },
          },
        }),
      )

      await authCommand.parseAsync(['logout', '--account', 'user-2'], { from: 'user' })

      expect(mockRemoveAccount).toHaveBeenCalledWith('user-2')
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.success).toBe(true)
      expect(output.removed).toBe('user-2')
    })

    it('outputs error and exits when no account configured', async () => {
      mockLoad.mockImplementation(() => Promise.resolve({ current_account: null, accounts: {} }))

      await expect(authCommand.parseAsync(['logout'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.error).toBeDefined()
    })
  })
})
