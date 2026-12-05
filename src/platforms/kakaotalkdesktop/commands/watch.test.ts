import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'

import { KakaoDesktopWatcher } from '../watcher'
import { watchCommand } from './watch'

let exitSpy: ReturnType<typeof spyOn>
let tickSpy: ReturnType<typeof spyOn>
let stderr: string[]

beforeEach(() => {
  // Commander keeps option values between parses of the same command.
  for (const o of watchCommand.options) watchCommand.setOptionValue(o.attributeName(), o.defaultValue)
  stderr = []
  exitSpy = spyOn(process, 'exit').mockImplementation((() => undefined) as never)
  tickSpy = spyOn(KakaoDesktopWatcher.prototype, 'tick').mockResolvedValue([])
  spyOn(process.stdout, 'write').mockImplementation(() => true)
  spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk))
    return true
  })
})

afterEach(() => {
  mock.restore()
})

const run = (...args: string[]) => watchCommand.parseAsync(['node', 'watch', ...args])

it('rejects an invalid --heartbeat before watching', async () => {
  for (const heartbeat of ['-1', '1.5', 'often']) {
    await run('--once', '--heartbeat', heartbeat)
  }
  expect(tickSpy).not.toHaveBeenCalled()
  expect(exitSpy.mock.calls).toEqual([[1], [1], [1]])
  expect(stderr.join('')).toContain('invalid_option')
})

it('--once exits 1 when the tick produced an error event', async () => {
  tickSpy.mockResolvedValue([{ type: 'error', error: 'not logged in', code: 'task_failed' }])
  await run('--once', '--heartbeat', '0')
  expect(exitSpy).toHaveBeenCalledWith(1)
})

it('--once --verbose reports token usage before exiting', async () => {
  await run('--once', '--heartbeat', '20', '--verbose')
  expect(stderr.join('')).toContain('[usage]')
  expect(exitSpy).toHaveBeenCalledWith(0)
})

it('--verbose reports token usage before a failed tick exits', async () => {
  tickSpy.mockRejectedValue(new Error('display gone'))
  exitSpy.mockImplementation(((code: number) => {
    stderr.push(`exit ${code}\n`)
  }) as never)
  await run('--once', '--heartbeat', '20', '--verbose')
  expect(stderr.join('')).toMatch(/\[usage\][\s\S]*exit 1/)
})

it('a second signal reports usage and exits at once', async () => {
  const runSpy = spyOn(KakaoDesktopWatcher.prototype, 'run').mockImplementation(
    async function (this: KakaoDesktopWatcher) {
      process.emit('SIGINT', 'SIGINT')
      expect(this.stopping).toBe(true)
      process.emit('SIGINT', 'SIGINT')
    },
  )
  exitSpy.mockImplementation(((code: number) => {
    stderr.push(`exit ${code}\n`)
  }) as never)
  const listeners = process.listenerCount('SIGINT')
  await run('--heartbeat', '20', '--verbose')
  expect(runSpy).toHaveBeenCalledTimes(1)
  expect(exitSpy.mock.calls[0]).toEqual([130])
  expect(stderr.join('')).toMatch(/^\[usage\][^\n]*\nexit 130\n/)
  expect(process.listenerCount('SIGINT')).toBe(listeners)
})
