import type Anthropic from '@anthropic-ai/sdk'

import type { DesktopController, DesktopWindow, MouseButton, ScrollDirection } from './controller'
import { encodePng } from './image'

export function solidPng(width: number, height: number, rgb: [number, number, number] = [240, 240, 240]): Buffer {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = rgb[0]
    data[i * 4 + 1] = rgb[1]
    data[i * 4 + 2] = rgb[2]
    data[i * 4 + 3] = 255
  }
  return encodePng({ width, height, data })
}

export const MAIN_WINDOW: DesktopWindow = { id: '1', name: '카카오톡', x: 0, y: 0, width: 1920, height: 1080 }

export class FakeDesktop implements DesktopController {
  calls: { op: string; args: unknown[] }[] = []
  screens: Buffer[]
  /** Front to back: `windowAt` returns the first one that contains the point. */
  windows: DesktopWindow[] = [MAIN_WINDOW]
  /** The focused window; while more than one is queued, each call takes the next. */
  active: (DesktopWindow | null)[] = [MAIN_WINDOW]
  /** Where clicks and moves leave the pointer. */
  pointer: [number, number] = [960, 540]
  /** Ids `visibleWindowIds` reports; defaults to the ids of `windows`. */
  visible: string[] | undefined
  constructor(screens: Buffer[] = [solidPng(1920, 1080)]) {
    this.screens = screens
  }
  private log(op: string, ...args: unknown[]) {
    this.calls.push({ op, args })
  }
  async screenshot() {
    this.log('screenshot')
    return this.screens.length > 1 ? this.screens.shift()! : this.screens[0]!
  }
  async click(x: number | undefined, y: number | undefined, button: MouseButton, count: number, modifiers?: string) {
    this.log('click', x, y, button, count, modifiers)
    if (x !== undefined && y !== undefined) this.pointer = [x, y]
  }
  async move(x: number, y: number) {
    this.log('move', x, y)
    this.pointer = [x, y]
  }
  async mouseDown() {
    this.log('mouseDown')
  }
  async mouseUp() {
    this.log('mouseUp')
  }
  async drag(from: [number, number], to: [number, number], modifiers?: string) {
    this.log('drag', from, to, modifiers)
  }
  async scroll(direction: ScrollDirection, amount: number, at?: [number, number], modifiers?: string) {
    this.log('scroll', direction, amount, at, modifiers)
  }
  async typeText(text: string) {
    this.log('typeText', text)
  }
  async key(combo: string, repeat?: number) {
    this.log('key', combo, repeat)
  }
  async holdKey(combo: string, seconds: number) {
    this.log('holdKey', combo, seconds)
  }
  async cursorPosition(): Promise<[number, number]> {
    return this.pointer
  }
  async windowAt(x: number, y: number) {
    return this.windows.find((w) => x >= w.x && x < w.x + w.width && y >= w.y && y < w.y + w.height) ?? null
  }
  async visibleWindowIds() {
    return this.visible ?? this.windows.map((w) => w.id)
  }
  async activeWindow() {
    return (this.active.length > 1 ? this.active.shift() : this.active[0]) ?? null
  }
}

let n = 0
export function toolUse(name: string, input: unknown, toolset: string | null = 'computer'): Anthropic.ToolUseBlock {
  return {
    type: 'tool_use',
    id: `toolu_${++n}`,
    name,
    input,
    caller: { type: 'direct' },
    ...(toolset ? { toolset_name: toolset } : {}),
  } as Anthropic.ToolUseBlock
}

export function reply(content: Anthropic.ContentBlock[], stop: Anthropic.StopReason = 'tool_use'): Anthropic.Message {
  return {
    id: `msg_${++n}`,
    type: 'message',
    role: 'assistant',
    model: 'claude-haiku-5-5',
    content,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 50 },
  } as unknown as Anthropic.Message
}

/** A scripted Messages client: returns the queued replies in order and records requests. */
export class ScriptedClient {
  requests: Anthropic.MessageCreateParamsNonStreaming[] = []
  constructor(private readonly replies: Anthropic.Message[]) {}
  messages = {
    create: async (params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> => {
      this.requests.push(structuredClone(params))
      const next = this.replies.shift()
      if (!next) throw new Error('ScriptedClient: no more replies')
      return next
    },
  }
}

export const noSleep = async () => {}
