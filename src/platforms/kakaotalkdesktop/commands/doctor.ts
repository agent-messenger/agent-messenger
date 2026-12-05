import { loadConfigWithSource } from '@anthropic-ai/sdk/core/credentials'
import { Command } from 'commander'

import { formatOutput } from '@/shared/utils/output'

import { execFile, type Exec } from '../controller'
import { resolveDisplay } from './shared'

export interface DoctorReport {
  ok: boolean
  display: string
  checks: { name: string; ok: boolean; detail: string }[]
}

export interface DoctorDeps {
  exec?: Exec
  env?: NodeJS.ProcessEnv
  /** The SDK's own profile lookup (`ant auth login`); null when no profile is configured. */
  loadProfile?: () => Promise<{ fromFile: boolean } | null>
}

export async function runDoctor(display: string, deps: DoctorDeps = {}): Promise<DoctorReport> {
  const { exec = execFile, env = process.env, loadProfile = () => loadConfigWithSource() } = deps
  const checks: DoctorReport['checks'] = []
  const has = async (bin: string, args: string[]) => {
    try {
      const r = await exec(bin, args, { env: { ...env, DISPLAY: display } })
      return { ok: r.code === 0, detail: (r.stdout.toString('utf8') || r.stderr).trim().split('\n')[0] ?? '' }
    } catch (e) {
      return { ok: false, detail: (e as Error).message }
    }
  }
  for (const [bin, args] of [
    ['xdotool', ['version']],
    ['xclip', ['-version']],
    ['import', ['-version']],
  ] as const) {
    checks.push({ name: bin, ...(await has(bin, [...args])) })
  }
  const geo = await has('xdotool', ['getdisplaygeometry'])
  checks.push({ name: `display ${display}`, ok: geo.ok, detail: geo.ok ? `geometry ${geo.detail}` : geo.detail })
  checks.push({ name: 'anthropic credentials', ...(await credentialCheck(env, loadProfile)) })
  return { ok: checks.every((c) => c.ok || c.name === 'anthropic credentials'), display, checks }
}

/** Mirrors `resolveAnthropicAuth`: environment variables first, then the SDK's profile resolution. */
async function credentialCheck(
  env: NodeJS.ProcessEnv,
  loadProfile: NonNullable<DoctorDeps['loadProfile']>,
): Promise<{ ok: boolean; detail: string }> {
  const fromEnv = env.ANTHROPIC_API_KEY
    ? 'ANTHROPIC_API_KEY'
    : env.CLAUDE_CODE_OAUTH_TOKEN?.trim()
      ? 'CLAUDE_CODE_OAUTH_TOKEN (Claude Code subscription)'
      : env.ANTHROPIC_AUTH_TOKEN
        ? 'ANTHROPIC_AUTH_TOKEN'
        : ''
  if (fromEnv) return { ok: true, detail: `found in environment: ${fromEnv}` }
  try {
    const profile = await loadProfile()
    if (profile) {
      return {
        ok: true,
        detail: profile.fromFile
          ? 'found an Anthropic profile (ant auth login)'
          : 'found workload identity federation settings in environment',
      }
    }
  } catch (err) {
    return { ok: false, detail: `the Anthropic profile could not be loaded: ${(err as Error).message}` }
  }
  return {
    ok: false,
    detail: 'none found: set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN, or run `ant auth login`',
  }
}

export const doctorCommand = new Command('doctor')
  .description('Check the display, xdotool/xclip/ImageMagick and Anthropic credentials')
  .option('--display <display>', 'X display (default $KAKAOTALK_DESKTOP_DISPLAY or :99, never $DISPLAY)')
  .option('--pretty', 'pretty-print JSON')
  .action(async (options: { display?: string; pretty?: boolean }) => {
    const report = await runDoctor(resolveDisplay(options.display))
    console.log(formatOutput(report, options.pretty))
    process.exit(report.ok ? 0 : 1)
  })
