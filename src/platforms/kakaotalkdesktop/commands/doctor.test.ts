import { describe, expect, it } from 'bun:test'

import type { Exec } from '../controller'
import { runDoctor } from './doctor'

const working: Exec = async (cmd, args) => ({
  code: 0,
  stdout: Buffer.from(args[0] === 'getdisplaygeometry' ? '1920 1080' : `${cmd} 1.0`),
  stderr: '',
})
const noProfile = async () => null
const credentials = (report: Awaited<ReturnType<typeof runDoctor>>) =>
  report.checks.find((c) => c.name === 'anthropic credentials')

describe('runDoctor', () => {
  it('passes when binaries and the display respond', async () => {
    const report = await runDoctor(':99', { exec: working, env: { ANTHROPIC_API_KEY: 'x' }, loadProfile: noProfile })
    expect(report.ok).toBe(true)
    expect(report.checks.find((c) => c.name === 'display :99')?.detail).toBe('geometry 1920 1080')
  })

  it('fails when the display is missing', async () => {
    const exec: Exec = async (_cmd, args) =>
      args[0] === 'getdisplaygeometry'
        ? { code: 1, stdout: Buffer.from(''), stderr: "Can't open display" }
        : { code: 0, stdout: Buffer.from('ok'), stderr: '' }
    const report = await runDoctor(':99', { exec, env: { ANTHROPIC_API_KEY: 'x' }, loadProfile: noProfile })
    expect(report.ok).toBe(false)
  })

  it('only warns when no credentials are found', async () => {
    const report = await runDoctor(':99', { exec: working, env: {}, loadProfile: noProfile })
    expect(report.ok).toBe(true)
    expect(credentials(report)?.ok).toBe(false)
  })

  it('accepts an ant auth login profile the SDK resolves', async () => {
    const report = await runDoctor(':99', { exec: working, env: {}, loadProfile: async () => ({ fromFile: true }) })
    expect(credentials(report)).toMatchObject({ ok: true, detail: expect.stringContaining('ant auth login') })
  })

  it('reports a profile the SDK cannot load', async () => {
    const report = await runDoctor(':99', {
      exec: working,
      env: {},
      loadProfile: async () => {
        throw new Error('ANTHROPIC_PROFILE names the profile "work", but it does not exist')
      },
    })
    expect(credentials(report)).toMatchObject({ ok: false, detail: expect.stringContaining('"work"') })
  })
})
