import { describe, expect, it } from 'bun:test'

import {
  execFile,
  normalizeKey,
  parseWindowIds,
  topLevelWindows,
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

// Root 0x1e3 has three top-level windows, topmost last: the window manager's frame 0x200021 around
// the main window 0xc00004 (which has a child 0xc00010), and an override-redirect popup 0xe00001.
const TREE = `xwininfo: Window id: 0x1e3 (the root window) (has no name)

  Root window id: 0x1e3 (the root window) (has no name)
  Parent window id: 0x0 (none)
     2 children:
     0xe00001 (has no name): ()  200x100+500+300  +500+300
     0x200021 (has no name): ()  394x664+443+58  +443+58
        1 child:
        0xc00004 "카카오톡": ("kakaotalk.exe" "kakaotalk.exe")  392x642+1+21  +444+79
           1 child:
           0xc00010 (has no name): ()  392x600+0+40  +444+119
`

function x11(pointerWindow: () => string, clientList = '_NET_CLIENT_LIST = window id # 0xc00004\n'): Exec {
  return async (cmd, args) => {
    const ok = (s: string) => ({ code: 0, stdout: Buffer.from(s), stderr: '' })
    if (cmd === 'xwininfo') return ok(TREE)
    if (cmd === 'xprop' && args[0] === '-root') return ok(clientList)
    if (cmd === 'xprop') return ok('_NET_FRAME_EXTENTS = 1, 1, 21, 1\n')
    if (args[0] === 'getactivewindow') return { code: 1, stdout: Buffer.from(''), stderr: '' }
    if (args[0] === 'mousemove') return ok(`X=5\nY=6\nSCREEN=0\nWINDOW=${pointerWindow()}\n`)
    if (args[0] === 'getwindowname') return ok('카카오톡\n')
    if (args[0] === 'getwindowgeometry') return ok('WINDOW=12582916\nX=444\nY=79\nWIDTH=392\nHEIGHT=642\nSCREEN=0\n')
    return ok('')
  }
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

  it('names the client window under the pointer, from a child window or the frame, frame included', async () => {
    const pointer = ['12582928', '2097185', '12582916'] // child, frame, client
    const desktop = new X11Controller(
      ':1',
      x11(() => pointer.shift()!),
    )
    const main = { id: '12582916', name: '카카오톡', x: 443, y: 58, width: 394, height: 664 }
    expect(await desktop.windowAt(500, 400)).toEqual(main)
    expect(await desktop.windowAt(500, 70)).toEqual(main)
    expect(await desktop.windowAt(500, 400)).toEqual(main)
    expect(await desktop.activeWindow()).toBeNull()
  })

  it('names no window over an unmanaged popup, the bare root window, or without a window manager list', async () => {
    expect(
      await new X11Controller(
        ':1',
        x11(() => '14680065'),
      ).windowAt(550, 350),
    ).toBeNull()
    expect(
      await new X11Controller(
        ':1',
        x11(() => '483'),
      ).windowAt(5, 6),
    ).toBeNull()
    const unmanaged = x11(() => '12582916', '_NET_CLIENT_LIST:  not found.\n')
    expect(await new X11Controller(':1', unmanaged).windowAt(500, 400)).toBeNull()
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

describe('topLevelWindows', () => {
  it('maps every window in xwininfo -root -tree to its top-level window', () => {
    expect(Object.fromEntries(topLevelWindows(TREE))).toEqual({
      '14680065': '14680065',
      '2097185': '2097185',
      '12582916': '2097185',
      '12582928': '2097185',
    })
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

  it('keeps the reason a forking program gives when it fails', async () => {
    const res = await execFile('sh', ['-c', 'echo cannot open display >&2; exit 3'], { forks: true })
    expect(res).toMatchObject({ code: 3, stderr: 'cannot open display\n' })
  })

  it('kills a hung command and rejects at the timeout', async () => {
    await expect(execFile('sleep', ['30'], { timeoutMs: 100 })).rejects.toMatchObject({ code: 'action_failed' })
  })
})
