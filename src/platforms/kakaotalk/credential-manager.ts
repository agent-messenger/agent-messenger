import { existsSync } from 'node:fs'
import { chmod, mkdir, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { getConfigDir } from '../../shared/utils/config-dir'
import { writeFileAtomic } from './atomic-file'
import type { KakaoAccountCredentials, KakaoConfig, KakaoDeviceType } from './types'

export interface PendingLoginState {
  device_uuid: string
  device_type: KakaoDeviceType
  email: string
  created_at: string
}

const LOCK_RETRY_MS = 20
const LOCK_TIMEOUT_MS = 10_000
// A holder only keeps the lock for one read-modify-write, so an older lock was left by a crashed process.
const LOCK_STALE_MS = 30_000

export class KakaoCredentialManager {
  private configDir: string
  private credentialsPath: string
  private lockPath: string
  private pendingLoginPath: string

  constructor(configDir?: string) {
    this.configDir = configDir ?? getConfigDir()
    this.credentialsPath = join(this.configDir, 'kakaotalk-credentials.json')
    this.lockPath = join(this.configDir, 'kakaotalk-credentials.lock')
    this.pendingLoginPath = join(this.configDir, 'kakaotalk-pending-login.json')
  }

  // Serializes credential mutations across agent-kakaotalk processes with an exclusive lock file.
  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    await mkdir(this.configDir, { recursive: true })
    const deadline = Date.now() + LOCK_TIMEOUT_MS

    for (;;) {
      try {
        await (await open(this.lockPath, 'wx', 0o600)).close()
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }

      const lockAge = await stat(this.lockPath).then(
        (info) => Date.now() - info.mtimeMs,
        (error: NodeJS.ErrnoException) => {
          if (error.code === 'ENOENT') return 0
          throw error
        },
      )
      if (lockAge > LOCK_STALE_MS) {
        await rm(this.lockPath, { force: true })
        continue
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for ${this.lockPath}. Remove it if no other agent-kakaotalk process is running.`,
        )
      }
      await sleep(LOCK_RETRY_MS)
    }

    try {
      return await fn()
    } finally {
      await rm(this.lockPath, { force: true })
    }
  }

  async load(): Promise<KakaoConfig> {
    if (!existsSync(this.credentialsPath)) {
      return { current_account: null, accounts: {} }
    }

    const content = await readFile(this.credentialsPath, 'utf-8')
    return JSON.parse(content) as KakaoConfig
  }

  async save(config: KakaoConfig): Promise<void> {
    const content = JSON.stringify(config, null, 2)
    await mkdir(this.configDir, { recursive: true })
    // TODO: Windows does not honor mode 0o600 — consider platform-specific credential storage
    await writeFileAtomic(this.credentialsPath, content)
  }

  async getAccount(id?: string): Promise<KakaoAccountCredentials | null> {
    const config = await this.load()

    if (id) {
      return config.accounts[id] ?? null
    }

    if (!config.current_account) {
      return null
    }

    return config.accounts[config.current_account] ?? null
  }

  async setAccount(account: KakaoAccountCredentials): Promise<void> {
    await this.withLock(async () => {
      const config = await this.load()
      config.accounts[account.account_id] = account

      if (!config.current_account) {
        config.current_account = account.account_id
      }

      await this.save(config)
    })
  }

  // Stores `next` only while the entry still holds the credentials in `expected`, so a slow
  // token refresh cannot restore an account removed by logout or overwrite a newer login.
  async replaceAccountIfUnchanged(expected: KakaoAccountCredentials, next: KakaoAccountCredentials): Promise<boolean> {
    return this.withLock(async () => {
      const config = await this.load()
      const current = config.accounts[expected.account_id]
      if (
        !current ||
        current.oauth_token !== expected.oauth_token ||
        current.refresh_token !== expected.refresh_token ||
        current.device_uuid !== expected.device_uuid
      ) {
        return false
      }

      config.accounts[expected.account_id] = next
      await this.save(config)
      return true
    })
  }

  async removeAccount(id: string): Promise<void> {
    await this.withLock(async () => {
      const config = await this.load()
      delete config.accounts[id]

      if (config.current_account === id) {
        config.current_account = Object.keys(config.accounts)[0] ?? null
      }

      await this.save(config)
    })
  }

  async listAccounts(): Promise<Array<KakaoAccountCredentials & { is_current: boolean }>> {
    const config = await this.load()
    return Object.values(config.accounts).map((account) => ({
      ...account,
      is_current: account.account_id === config.current_account,
    }))
  }

  async setCurrentAccount(id: string): Promise<void> {
    await this.withLock(async () => {
      const config = await this.load()
      config.current_account = id
      await this.save(config)
    })
  }

  async savePendingLogin(state: PendingLoginState): Promise<void> {
    await mkdir(this.configDir, { recursive: true })
    await writeFile(this.pendingLoginPath, JSON.stringify(state, null, 2))
    await chmod(this.pendingLoginPath, 0o600)
  }

  async loadPendingLogin(): Promise<PendingLoginState | null> {
    if (!existsSync(this.pendingLoginPath)) return null
    const content = await readFile(this.pendingLoginPath, 'utf-8')
    return JSON.parse(content) as PendingLoginState
  }

  async clearPendingLogin(): Promise<void> {
    if (existsSync(this.pendingLoginPath)) {
      await rm(this.pendingLoginPath, { force: true })
    }
  }
}

export { KakaoCredentialManager as CredentialManager }
