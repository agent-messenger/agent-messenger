import { afterEach, beforeEach, describe, expect, mock, spyOn, it } from 'bun:test'

const originalConsoleLog = console.log

const mockLoad = mock(() => Promise.resolve({ current_account: null, accounts: {} }))
const mockGetAccount = mock(() => Promise.resolve(null))
const mockListAccounts = mock(() => Promise.resolve([]))
const mockSetAccount = mock(() => Promise.resolve())
const mockSetCurrentAccount = mock(() => Promise.resolve())
const mockRemoveAccount = mock(() => Promise.resolve())
const mockLoadPendingLogin = mock(() => Promise.resolve(null))

mock.module('../credential-manager', () => ({
  CredentialManager: class {
    load = mockLoad
    getAccount = mockGetAccount
    listAccounts = mockListAccounts
    setAccount = mockSetAccount
    setCurrentAccount = mockSetCurrentAccount
    removeAccount = mockRemoveAccount
    loadPendingLogin = mockLoadPendingLogin
  },
  KakaoCredentialManager: class {
    load = mockLoad
    getAccount = mockGetAccount
    listAccounts = mockListAccounts
    setAccount = mockSetAccount
    setCurrentAccount = mockSetCurrentAccount
    removeAccount = mockRemoveAccount
    loadPendingLogin = mockLoadPendingLogin
  },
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
    mockSetCurrentAccount.mockReset()
    mockRemoveAccount.mockReset()
    mockLoadPendingLogin.mockReset()

    mockLoad.mockImplementation(() => Promise.resolve({ current_account: null, accounts: {} }))
    mockGetAccount.mockImplementation(() => Promise.resolve(null))
    mockListAccounts.mockImplementation(() => Promise.resolve([]))
    mockSetAccount.mockImplementation(() => Promise.resolve())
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

      expect(mockSetAccount).toHaveBeenCalledTimes(1)
      const saved = mockSetAccount.mock.calls[0][0]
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
      expect(mockSetAccount).toHaveBeenCalledWith({
        ...pcAccount,
        oauth_token: 'new-access-token',
        refresh_token: 'stored-refresh-token',
        updated_at: expect.any(String),
      })
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toMatchObject({ account_id: 'user-2', refreshed: true, expires_in: null })
    })

    it('exits with account_not_found when the account does not exist', async () => {
      await expect(authCommand.parseAsync(['refresh', '--account', 'missing'], { from: 'user' })).rejects.toThrow(
        'process.exit',
      )

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('account_not_found')
      expect(output.error).toContain('missing')
      expect(fetchSpy).not.toHaveBeenCalled()
    })

    it('exits with refresh_token_missing and points to auth login when no refresh token is stored', async () => {
      const { refresh_token: _omitted, ...withoutRefreshToken } = storedAccount
      mockGetAccount.mockImplementation(() => Promise.resolve(withoutRefreshToken))

      await expect(authCommand.parseAsync(['refresh'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_token_missing')
      expect(output.error).toContain('auth login')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockSetAccount).not.toHaveBeenCalled()
    })

    it('exits with refresh_unsupported_auth_method for a desktop-extracted credential', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve({ ...storedAccount, auth_method: 'extract' as const }))

      await expect(authCommand.parseAsync(['refresh'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_unsupported_auth_method')
      expect(fetchSpy).not.toHaveBeenCalled()
      expect(mockSetAccount).not.toHaveBeenCalled()
    })

    it('reports refresh_persist_failed when the rotated tokens cannot be saved', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      mockSetAccount.mockImplementation(() => Promise.reject(new Error('EIO: injected write failure')))
      respondWith({ status: 0, access_token: 'new-access-token', refresh_token: 'new-refresh-token' })

      await expect(authCommand.parseAsync(['refresh'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output.code).toBe('refresh_persist_failed')
      expect(output.error).toContain('auth login')
      for (const token of ['stored-access-token', 'stored-refresh-token', 'new-access-token', 'new-refresh-token']) {
        expect(printedOutput()).not.toContain(token)
      }
    })

    it('surfaces a Kakao rejection code and status, keeps the stored credential, and prints no token', async () => {
      mockGetAccount.mockImplementation(() => Promise.resolve(storedAccount))
      respondWith({ status: -950, message: 'rejected' }, 401)

      await expect(authCommand.parseAsync(['refresh'], { from: 'user' })).rejects.toThrow('process.exit')

      expect(processExitSpy).toHaveBeenCalledWith(1)
      const output = JSON.parse(consoleLogSpy.mock.calls[0][0])
      expect(output).toMatchObject({ code: 'refresh_rejected', server_status: -950, http_status: 401 })
      expect(output.error).toContain('auth login')
      expect(mockSetAccount).not.toHaveBeenCalled()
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
