import { describe, expect, it } from 'bun:test'

import {
  execFile,
  normalizeKey,
  parseWindowIds,
  splitModifiers,
  X11Controller,
  type Exec,
  type ExecOptions,
} from './controller'
import { KakaoDesktopError } from './types'

function recorder(code = 0, served?: string) {
  const calls: ({ cmd: string; args: string[]; display?: string } & Omit<ExecOptions, 'env'>)[] = []
  let clipboard = ''
  const exec: Exec = async (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input, display: opts?.env?.DISPLAY, forks: opts?.forks })
    if (cmd === 'xclip' && args.includes('-in')) clipboard = String(opts?.input)
    const stdout =
      cmd === 'xdotool' && args[0] === 'getmouselocation'
        ? 'X=12\nY=34\n'
        : cmd === 'xclip' && args.includes('-out')
          ? (served ?? clipboard)
          : ''
    return { code, stdout: Buffer.from(stdout), stderr: code ? 'boom' : '' }
  }
  return { calls, exec }
}

describe('X11Controller', () => {
  it('clicks with modifiers on the configured display', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':42', exec).click(10, 20, 'left', 2, 'ctrl+shift')
    expect(calls[0]!.display).toBe(':42')
    expect(calls[0]!.args).toEqual([
      'mousemove',
      '10',
      '20',
      'keydown',
      'ctrl',
      'keydown',
      'shift',
      'click',
      '--repeat',
      '2',
      '--delay',
      '90',
      '1',
      'keyup',
      'ctrl',
      'keyup',
      'shift',
    ])
  })

  it('types through the clipboard so Hangul works under Wine', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':1', exec).typeText('안녕하세요')
    expect(calls[0]).toMatchObject({
      cmd: 'xclip',
      args: ['-selection', 'clipboard', '-in'],
      input: '안녕하세요',
      forks: true,
    })
    expect(calls[1]).toMatchObject({ cmd: 'xclip', args: ['-selection', 'clipboard', '-out'] })
    expect(calls[2]!.args).toEqual(['key', '--clearmodifiers', 'ctrl+v'])
  })

  it('does not paste when the clipboard does not serve the text', async () => {
    const { calls, exec } = recorder(0, 'stale draft')
    await expect(new X11Controller(':1', exec).typeText('안녕하세요')).rejects.toMatchObject({
      code: 'action_failed',
    })
    expect(calls.some((c) => c.args.includes('ctrl+v'))).toBe(false)
  })

  // xdotool 3.20160805 never returns from `mousemove --sync` to where the pointer already is.
  it('never waits on mousemove --sync', async () => {
    const { calls, exec } = recorder()
    const desktop = new X11Controller(':1', exec)
    await desktop.click(10, 20, 'left', 1)
    await desktop.click(10, 20, 'left', 1)
    await desktop.move(10, 20)
    await desktop.drag([1, 2], [1, 2])
    await desktop.scroll('up', 1, [10, 20])
    expect(calls.some((c) => c.args.includes('--sync'))).toBe(false)
  })

  it('scrolls with wheel buttons', async () => {
    const { calls, exec } = recorder()
    await new X11Controller(':1', exec).scroll('down', 3, [5, 6])
    expect(calls[0]!.args).toEqual(['mousemove', '5', '6', 'click', '--repeat', '3', '--delay', '60', '5'])
  })

  it('reads the cursor position', async () => {
    const { exec } = recorder()
    expect(await new X11Controller(':1', exec).cursorPosition()).toEqual([12, 34])
  })

  it('falls back to xdotool without a window manager list, and reads the focused window', async () => {
    const exec: Exec = async (cmd, args) => {
      if (cmd === 'xprop') return { code: 1, stdout: Buffer.from(''), stderr: 'no such atom' }
      const out: Record<string, string> = {
        mousemove: 'X=5\nY=6\nSCREEN=0\nWINDOW=4194307\n',
        getwindowname: '드레스샵\n',
        getwindowgeometry: 'WINDOW=4194307\nX=960\nY=0\nWIDTH=380\nHEIGHT=640\nSCREEN=0\n',
      }
      if (args[0] === 'getactivewindow') return { code: 1, stdout: Buffer.from(''), stderr: '' }
      return { code: 0, stdout: Buffer.from(out[args[0]!] ?? ''), stderr: '' }
    }
    const desktop = new X11Controller(':1', exec)
    expect(await desktop.windowAt(5, 6)).toEqual({
      id: '4194307',
      name: '드레스샵',
      x: 960,
      y: 0,
      width: 380,
      height: 640,
    })
    expect(await desktop.activeWindow()).toBeNull()
  })

  // Under openbox, xdotool getmouselocation returned the unnamed frame (0x20021f) instead of
  // the KakaoTalk window inside it, so read-only clicks on the main window were refused.
  it('finds the topmost visible app window from the stacking list, frame included', async () => {
    // 0xc00004 main window (undecorated), 0x600002 Wine tray (decorated), 0x400003 hidden chat window.
    const windows: Record<string, { name: string; geo: [number, number, number, number]; frame: string }> = {
      '12582916': { name: '카카오톡', geo: [444, 79, 392, 642], frame: '' },
      '6291458': { name: '', geo: [3, 29, 160, 20], frame: '_NET_FRAME_EXTENTS = 1, 1, 20, 1\n' },
      '4194307': { name: '민지', geo: [400, 100, 380, 640], frame: '' },
    }
    const exec: Exec = async (cmd, args) => {
      const ok = (s: string) => ({ code: 0, stdout: Buffer.from(s), stderr: '' })
      if (cmd === 'xprop' && args[0] === '-root') {
        return ok('_NET_CLIENT_LIST_STACKING = window id # 0xc00004, 0x400003, 0x600002\n')
      }
      if (cmd === 'xprop') return ok(windows[args[1]!]!.frame)
      if (args[0] === 'search') return ok('12582916\n6291458\n')
      const w = windows[args.at(-1)!]
      if (args[0] === 'getwindowname') return ok(`${w!.name}\n`)
      if (args[0] === 'getwindowgeometry') {
        const [x, y, width, height] = w!.geo
        return ok(`WINDOW=${args.at(-1)}\nX=${x}\nY=${y}\nWIDTH=${width}\nHEIGHT=${height}\nSCREEN=0\n`)
      }
      return ok('')
    }
    const desktop = new X11Controller(':1', exec)
    expect(await desktop.windowAt(476, 197)).toMatchObject({ id: '12582916', name: '카카오톡', x: 444, y: 79 })
    // The tray's drawn title bar belongs to the tray window.
    expect(await desktop.windowAt(152, 18)).toEqual({ id: '6291458', name: '', x: 2, y: 9, width: 162, height: 41 })
    expect(await desktop.windowAt(1000, 700)).toBeNull()
  })

  it('lists visible windows, and none when xdotool finds nothing', async () => {
    const found: Exec = async () => ({ code: 0, stdout: Buffer.from('4194307\n4194310\n'), stderr: '' })
    expect(await new X11Controller(':1', found).visibleWindowIds()).toEqual(['4194307', '4194310'])
    const none: Exec = async () => ({ code: 1, stdout: Buffer.from(''), stderr: '' })
    expect(await new X11Controller(':1', none).visibleWindowIds()).toEqual([])
  })

  it('raises action_failed on a non-zero exit', async () => {
    const { exec } = recorder(1)
    await expect(new X11Controller(':1', exec).key('Return')).rejects.toBeInstanceOf(KakaoDesktopError)
  })

  it('raises screenshot_failed when capture fails', async () => {
    const { exec } = recorder(1)
    await expect(new X11Controller(':1', exec).screenshot()).rejects.toMatchObject({ code: 'screenshot_failed' })
  })
})

describe('parseWindowIds', () => {
  it('turns xprop hex ids into xdotool decimal ids', () => {
    expect(parseWindowIds('_NET_CLIENT_LIST_STACKING = window id # 0xc00004, 0x600002\n')).toEqual([
      '12582916',
      '6291458',
    ])
    expect(parseWindowIds('_NET_CLIENT_LIST_STACKING:  not found.\n')).toEqual([])
  })
})

describe('key helpers', () => {
  it('maps model key names to X keysyms', () => {
    expect(normalizeKey('Enter')).toBe('Return')
    expect(normalizeKey('ctrl+a')).toBe('ctrl+a')
    expect(normalizeKey('cmd+Backspace')).toBe('super+BackSpace')
    expect(normalizeKey('esc')).toBe('Escape')
  })

  it('splits modifiers with the same aliases as keys', () => {
    expect(splitModifiers('ctrl+cmd')).toEqual(['ctrl', 'super'])
    expect(splitModifiers('Control+shift')).toEqual(['ctrl', 'shift'])
    expect(splitModifiers(undefined)).toEqual([])
  })

  it('rejects keys and modifiers outside the allowlist', () => {
    for (const combo of ['type', 'ctrl+exec', '--window', 'a b', 'ctrl+', 'shift']) {
      expect(() => normalizeKey(combo)).toThrow(KakaoDesktopError)
    }
    expect(() => splitModifiers('ctrl+search')).toThrow(KakaoDesktopError)
  })

  it('never runs xdotool with a rejected key or modifier', async () => {
    const { calls, exec } = recorder()
    const desktop = new X11Controller(':1', exec)
    await expect(desktop.key('Return exec sh')).rejects.toBeInstanceOf(KakaoDesktopError)
    await expect(desktop.click(1, 1, 'left', 1, 'ctrl+exec')).rejects.toBeInstanceOf(KakaoDesktopError)
    expect(calls).toEqual([])
  })
})

describe('execFile', () => {
  it('returns when a forking program exits, even though its child keeps the pipes open', async () => {
    const started = Date.now()
    // The shell exits at once; its background child holds stdout/stderr for 5 s.
    const res = await execFile('sh', ['-c', 'sleep 5 & exit 0'], { forks: true })
    expect(res.code).toBe(0)
    expect(Date.now() - started).toBeLessThan(2000)
  })

  it('kills a hung command and rejects at the timeout', async () => {
    await expect(execFile('sleep', ['30'], { timeoutMs: 100 })).rejects.toMatchObject({ code: 'action_failed' })
  })
})
