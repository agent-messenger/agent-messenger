import type Anthropic from '@anthropic-ai/sdk'
import type { z } from 'zod'

import {
  parseKeyCombo,
  type DesktopController,
  type DesktopWindow,
  type MouseButton,
  type ScrollDirection,
} from './controller'
import {
  crop,
  decodePng,
  encodePng,
  resize,
  scaleScreenshot,
  computeScale,
  toScreen,
  type ScaledScreenshot,
} from './image'
import { ActionPacer, realSleep, type Sleep } from './pacing'
import { KakaoDesktopError, type KakaoDesktopRunResult, type KakaoDesktopUsage } from './types'

/**
 * A small computer-use loop on the Messages API with the
 * `computer_toolset_20260801` toolset (GA, no beta header).
 *
 * Each task is one short loop: the model sees the screen, acts through the
 * toolset members, and ends by calling a task-specific `finish` tool whose
 * input is the structured result. The default model is Claude Haiku 5.5: the
 * screens are simple and the loop is cheap enough to poll.
 */

export const DEFAULT_MODEL = 'claude-haiku-5-5'
export const DEFAULT_MAX_STEPS = 20

/** The slice of the SDK client the loop uses, so tests can pass a fake. */
export interface MessagesClient {
  messages: {
    create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message>
  }
}

export interface AgentTask<T> {
  /** What to do, in plain words. */
  instruction: string
  /** JSON Schema of `result` in the finish tool (strict-compatible). */
  resultSchema: Record<string, unknown>
  /** Validates and types the model's `result`. */
  resultParser: z.ZodType<T>
  /**
   * Read-only tasks cannot post or change anything, whatever the model does: clicks go
   * only to the regions of a window that a read needs (see `readOnlyClick`), typing and
   * editing keys reach only the main window's search field right after a click on it,
   * only navigation keys work, and right-click, drag and modifiers are refused.
   */
  readOnly: boolean
  /**
   * Read-only tasks only: also allow clicks below the title bar of windows that
   * opened during this task, such as the profile card the self-chat route opens,
   * except on the bottom-row toolbar and Send button and the header buttons a chat
   * window has there. Windows that were already open, like a chat window that may
   * hold a draft, stay refused.
   */
  clickNewWindows?: boolean
}

interface InputPolicy {
  readOnly: boolean
  /** Windows visible when the task started; null when new windows get no exception. */
  openedBefore: ReadonlySet<string> | null
  /**
   * The last click of a read-only task landed in the main window's search field row, and no key
   * that can move focus (Tab, Up, Down, paging, Escape) was pressed since.
   */
  searchFocused: boolean
}

export interface ComputerAgentOptions {
  model?: string
  maxSteps?: number
  effort?: 'low' | 'medium' | 'high'
  maxLongEdge?: number
  pacer?: ActionPacer
  sleep?: Sleep
  /** Called for every executed action, for logs and audits. */
  onAction?: (name: string, input: unknown) => void
  /**
   * Sent as the first system block, before the agent's own prompt. Claude Code
   * subscription OAuth tokens are only served when the request identifies as
   * Claude Code (see `resolveAnthropicAuth`).
   */
  systemPrefix?: string
}

const SYSTEM_PROMPT = `You operate the official KakaoTalk desktop app (Windows build under Wine) on a Linux display, on behalf of the account owner.
- Work like a careful person: look, then act. Prefer a few deliberate actions per turn and end the turn with a screenshot when you need to see the result.
- Coordinates are pixels of the latest full screenshot.
- KakaoTalk layout: the left rail switches between Friends, Chats and More. The chat list shows chat name, last message, time and an unread badge. Double-click a chat row to open it in its own window. A chat window has the message history above and the message input box at the bottom.
- Use the search field (magnifier icon at the top of the list) to find a chat by name. Close any popups or ads with their X button, but never close or minimize the main KakaoTalk window itself.
- Never send, delete, block, report, add friends or change settings unless the task says so. Never type into the message input box unless the task says so.
- In read-only tasks, clicks inside a chat window are refused except on its title bar, and typing only works in the main window's search field right after you click inside the field itself (not the magnifier icon above it), until a key such as Tab or Down moves focus. Clicks on the main window's title bar, its right edge (except the search field's clear button) and the bottom of its left rail are refused too. Scroll a chat with the mouse wheel and close it with Escape or its X button. Right-click, drag, held keys and modifier keys are refused.
- Escape is refused while the main window is in front: there it hides KakaoTalk. Close popups and clear the search field with their X buttons.
- When you have the answer, call the finish tool once. If the task cannot be done (not logged in, chat not found, a dialog you do not understand), call finish with success=false and say why in note.`

const FINISH_TOOL_NAME = 'finish'

/** Title of the main KakaoTalk window (tabs, chat list, search) in Korean and English builds. */
const MAIN_WINDOW_TITLES = new Set(['카카오톡', 'KakaoTalk'])
/** Dialogs can carry the main window's title; the main window is at least this tall. */
const MAIN_WINDOW_MIN_HEIGHT_PX = 400

/*
 * Read-only click regions, in pixels from the edges of a window's frame. Under Wine the X
 * server sees KakaoTalk's windows but none of the controls it draws inside them, so a click
 * is placed by where it lands in its window, after KakaoTalk's layout.
 */
/** Height of a window's title bar, where its close button is. */
const TITLE_BAR_PX = 40
/** Main window: the left rail with the Friends and Chats tabs. */
const RAIL_PX = 72
/** Main window: the foot of the left rail, with the notification switch and settings. */
const RAIL_FOOT_PX = 180
/**
 * Main window: the search field row, below the header with the list title, the magnifier and the
 * add-friend and new-chat buttons (header y 45-70, search row y 86-121 from the frame's top). Only a
 * click in this row counts as focusing the search field.
 */
const SEARCH_ROW_TOP_PX = 85
const SEARCH_ROW_BOTTOM_PX = 125
/**
 * Main window: its right edge, with the header buttons above the search row and the chat rows'
 * buttons below it. Only the search field's clear button, in the search row, may be clicked there.
 */
const RIGHT_EDGE_PX = 44
/** Chat window: the bottom row, with the toolbar (emoticons, files) on the left and Send on the right. */
const BOTTOM_ROW_PX = 48
const TOOLBAR_PX = 220
const SEND_BUTTON_PX = 120
/** Chat window: the header under the title bar, with the call and menu buttons at its right end. */
const HEADER_PX = 110
const HEADER_BUTTONS_PX = 160

/** Keys a read-only task may press in any window. */
const NAVIGATION_KEYS = new Set(['Escape', 'Tab', 'Up', 'Down', 'Left', 'Right', 'Page_Up', 'Page_Down', 'Home', 'End'])
/** Keys a read-only task may press only in the main window, to edit its search field. */
const SEARCH_EDIT_KEYS = new Set(['BackSpace', 'Delete'])
/** Navigation keys that move the caret inside a text field, not focus out of it. */
const CARET_KEYS = new Set(['Left', 'Right', 'Home', 'End'])
/** Actions a read-only task never needs; they open menus, drop files or hold modifiers. */
const READ_ONLY_REFUSED = new Set([
  'right_click',
  'middle_click',
  'left_click_drag',
  'left_mouse_down',
  'left_mouse_up',
  'hold_key',
])

export function isMainWindow(win: DesktopWindow): boolean {
  return MAIN_WINDOW_TITLES.has(win.name.trim()) && win.height >= MAIN_WINDOW_MIN_HEIGHT_PX
}

function refused(reason: string): KakaoDesktopError {
  return new KakaoDesktopError(`Refused in a read-only task: ${reason}.`, 'action_failed')
}

export class ComputerAgent {
  /** Tokens and steps of every task this agent ran, failed ones included; added to as tasks end. */
  readonly usage: KakaoDesktopUsage = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    steps: 0,
    actions: 0,
  }
  private readonly model: string
  private readonly maxSteps: number
  private readonly effort: 'low' | 'medium' | 'high'
  private readonly maxLongEdge: number | undefined
  private readonly pacer: ActionPacer
  private readonly sleep: Sleep

  constructor(
    private readonly client: MessagesClient,
    private readonly desktop: DesktopController,
    private readonly opts: ComputerAgentOptions = {},
  ) {
    this.model = opts.model ?? DEFAULT_MODEL
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS
    this.effort = opts.effort ?? 'low'
    this.maxLongEdge = opts.maxLongEdge
    this.pacer = opts.pacer ?? new ActionPacer()
    this.sleep = opts.sleep ?? realSleep
  }

  private async capture(): Promise<ScaledScreenshot> {
    return scaleScreenshot(await this.desktop.screenshot(), this.maxLongEdge)
  }

  async run<T>(task: AgentTask<T>): Promise<KakaoDesktopRunResult<T>> {
    const usage: KakaoDesktopUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      steps: 0,
      actions: 0,
    }
    try {
      return await this.runTask(task, usage)
    } finally {
      // A task that failed still used these tokens.
      for (const k of Object.keys(usage) as (keyof KakaoDesktopUsage)[]) this.usage[k] += usage[k]
    }
  }

  private async runTask<T>(task: AgentTask<T>, usage: KakaoDesktopUsage): Promise<KakaoDesktopRunResult<T>> {
    const policy: InputPolicy = {
      readOnly: task.readOnly,
      openedBefore: task.readOnly && task.clickNewWindows ? new Set(await this.desktop.visibleWindowIds()) : null,
      searchFocused: false,
    }
    let shot = await this.capture()

    const finishTool: Anthropic.Tool = {
      name: FINISH_TOOL_NAME,
      description: 'Call once when the task is done or cannot be done. `result` carries the answer.',
      strict: true,
      input_schema: {
        type: 'object',
        properties: {
          success: { type: 'boolean' },
          note: { type: 'string', description: 'Short reason, especially when success is false.' },
          result: task.resultSchema,
        },
        required: ['success', 'note', 'result'],
        additionalProperties: false,
      },
    }

    const tools: Anthropic.ToolUnion[] = [
      { type: 'computer_toolset_20260801', cache_control: { type: 'ephemeral' } },
      finishTool,
    ]

    const messages: Anthropic.MessageParam[] = [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `Task: ${task.instruction}\n\nThe current screen is attached (${shot.width}x${shot.height}).`,
          },
          imageBlock(shot.png),
        ],
      },
    ]

    let nudges = 0
    while (usage.steps < this.maxSteps) {
      usage.steps++
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: 8000,
        system: this.opts.systemPrefix
          ? [
              { type: 'text', text: this.opts.systemPrefix },
              { type: 'text', text: SYSTEM_PROMPT },
            ]
          : SYSTEM_PROMPT,
        tools,
        tool_choice: { type: 'auto' },
        output_config: { effort: this.effort },
        cache_control: { type: 'ephemeral' },
        messages,
      })
      usage.input_tokens += response.usage.input_tokens
      usage.output_tokens += response.usage.output_tokens
      usage.cache_read_input_tokens += response.usage.cache_read_input_tokens ?? 0

      if (response.stop_reason === 'refusal') {
        throw new KakaoDesktopError('The model declined this task.', 'model_refused')
      }
      // Pass every block back unchanged (thinking blocks included).
      messages.push({ role: 'assistant', content: response.content as Anthropic.ContentBlockParam[] })

      if (response.stop_reason === 'pause_turn') continue
      if (response.stop_reason === 'max_tokens') {
        throw new KakaoDesktopError('The model ran out of output tokens mid-turn.', 'model_error')
      }

      const calls = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use')
      if (calls.length === 0) {
        if (++nudges > 2) throw new KakaoDesktopError('The model stopped without calling finish.', 'task_failed')
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Continue the task, then call finish.' }] })
        continue
      }

      const results: Anthropic.ToolResultBlockParam[] = []
      let failed = false
      for (const call of calls) {
        if (call.name === FINISH_TOOL_NAME && !call.toolset_name) {
          // A finish next to actions would answer before the model saw their results.
          if (calls.length > 1) {
            results.push(
              errorResult(call, 'Not accepted: call finish alone, after you have seen the results of your actions.'),
            )
            continue
          }
          return {
            result: parseFinish(call.input, task.resultParser),
            usage,
            frame: { scale: shot.scale, screenWidth: shot.screenWidth, screenHeight: shot.screenHeight },
          }
        }
        if (failed) {
          results.push(errorResult(call, 'Not executed: an earlier computer action in this turn failed.'))
          continue
        }
        try {
          const out = await this.execute(call, shot, policy)
          usage.actions++
          if (out.kind === 'screenshot') {
            shot = out.shot
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: 'computer',
              content: [imageBlock(shot.png)],
            })
          } else if (out.kind === 'image') {
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: 'computer',
              content: [imageBlock(out.png)],
            })
          } else {
            results.push({
              type: 'tool_result',
              tool_use_id: call.id,
              toolset_name: call.toolset_name ?? undefined,
              content: [{ type: 'text', text: out.text }],
            })
          }
        } catch (err) {
          failed = true
          results.push(errorResult(call, (err as Error).message))
        }
      }
      messages.push({ role: 'user', content: results })
    }
    throw new KakaoDesktopError(`No result after ${this.maxSteps} model steps.`, 'step_limit')
  }

  private async execute(
    call: Anthropic.ToolUseBlock,
    shot: ScaledScreenshot,
    policy: InputPolicy,
  ): Promise<
    { kind: 'text'; text: string } | { kind: 'screenshot'; shot: ScaledScreenshot } | { kind: 'image'; png: Buffer }
  > {
    const { readOnly } = policy
    if (call.toolset_name !== 'computer') {
      throw new KakaoDesktopError(`Unknown tool ${call.name}.`, 'action_failed')
    }
    const input = (call.input ?? {}) as Record<string, unknown>
    const screen = { width: shot.screenWidth, height: shot.screenHeight }
    const pt = (v: unknown): [number, number] | undefined => {
      if (!Array.isArray(v) || v.length !== 2) return undefined
      return toScreen([Number(v[0]), Number(v[1])], shot.scale, screen)
    }
    const text = typeof input.text === 'string' ? input.text : undefined
    this.opts.onAction?.(call.name, input)
    if (readOnly && READ_ONLY_REFUSED.has(call.name)) throw refused(`${call.name} is not available`)

    switch (call.name) {
      case 'screenshot':
        return { kind: 'screenshot', shot: await this.capture() }
      case 'zoom': {
        const r = Array.isArray(input.region) ? input.region.map(Number) : []
        if (r.length !== 4) throw new KakaoDesktopError('zoom needs region [x0, y0, x1, y1].', 'action_failed')
        const full = decodePng(await this.desktop.screenshot())
        const s = shot.scale
        const part = crop(full, r[0]! / s, r[1]! / s, r[2]! / s, r[3]! / s)
        const zs = computeScale(part.width, part.height, this.maxLongEdge)
        const out =
          zs === 1
            ? part
            : resize(part, Math.max(1, Math.round(part.width * zs)), Math.max(1, Math.round(part.height * zs)))
        return { kind: 'image', png: encodePng(out) }
      }
      case 'left_click':
      case 'right_click':
      case 'middle_click':
      case 'double_click':
      case 'triple_click': {
        const button: MouseButton =
          call.name === 'right_click' ? 'right' : call.name === 'middle_click' ? 'middle' : 'left'
        const count = call.name === 'double_click' ? 2 : call.name === 'triple_click' ? 3 : 1
        const p = pt(input.coordinate)
        if (readOnly && text) throw refused('clicks with modifier keys are not available')
        const inSearch = readOnly
          ? await this.readOnlyClick(p ?? (await this.desktop.cursorPosition()), policy.openedBefore)
          : false
        await this.pacer.beforeAction()
        await this.desktop.click(p?.[0], p?.[1], button, count, text)
        policy.searchFocused = inSearch
        return { kind: 'text', text: 'OK' }
      }
      case 'left_click_drag': {
        const from = pt(input.start_coordinate)
        const to = pt(input.coordinate)
        if (!from || !to)
          throw new KakaoDesktopError('left_click_drag needs start_coordinate and coordinate.', 'action_failed')
        await this.pacer.beforeAction()
        await this.desktop.drag(from, to, text)
        return { kind: 'text', text: 'OK' }
      }
      case 'mouse_move': {
        const p = pt(input.coordinate)
        if (!p) throw new KakaoDesktopError('mouse_move needs coordinate.', 'action_failed')
        await this.desktop.move(p[0], p[1])
        return { kind: 'text', text: 'OK' }
      }
      case 'left_mouse_down':
        await this.pacer.beforeAction()
        await this.desktop.mouseDown()
        return { kind: 'text', text: 'OK' }
      case 'left_mouse_up':
        await this.desktop.mouseUp()
        return { kind: 'text', text: 'OK' }
      case 'cursor_position': {
        const [x, y] = await this.desktop.cursorPosition()
        return { kind: 'text', text: `X=${Math.round(x * shot.scale)},Y=${Math.round(y * shot.scale)}` }
      }
      case 'scroll': {
        const dir = input.scroll_direction as ScrollDirection
        if (!['up', 'down', 'left', 'right'].includes(dir))
          throw new KakaoDesktopError('scroll needs scroll_direction.', 'action_failed')
        if (readOnly && text) throw refused('scrolling with modifier keys is not available')
        await this.pacer.beforeAction()
        await this.desktop.scroll(dir, Number(input.scroll_amount ?? 3), pt(input.coordinate), text)
        return { kind: 'text', text: 'OK' }
      }
      case 'type': {
        if (text === undefined) throw new KakaoDesktopError('type needs text.', 'action_failed')
        if (readOnly) {
          if (/[\r\n]/.test(text)) throw refused('newlines are not allowed')
          await this.assertSearchFocused(policy, 'typing')
        }
        await this.pacer.beforeAction()
        await this.desktop.typeText(text)
        return { kind: 'text', text: 'OK' }
      }
      case 'key':
      case 'hold_key': {
        if (text === undefined) throw new KakaoDesktopError(`${call.name} needs text.`, 'action_failed')
        const combo = parseKeyCombo(text)
        if (combo.key === 'Escape') await this.assertMainWindowNotFocused()
        if (readOnly) {
          const navigation = combo.modifiers.length === 0 && NAVIGATION_KEYS.has(combo.key)
          const searchEdit = combo.modifiers.length === 0 && SEARCH_EDIT_KEYS.has(combo.key)
          if (!navigation && !searchEdit) {
            throw refused(
              `${text} is not a navigation key (Return/Enter can send a message; double-click a search result or chat row instead)`,
            )
          }
          if (searchEdit) await this.assertSearchFocused(policy, text)
        }
        const keepsFocus =
          combo.modifiers.length === 0 && (SEARCH_EDIT_KEYS.has(combo.key) || CARET_KEYS.has(combo.key))
        if (!keepsFocus) policy.searchFocused = false
        await this.pacer.beforeAction()
        if (call.name === 'key') await this.desktop.key(text, Number(input.repeat ?? 1))
        else await this.desktop.holdKey(text, Math.min(10, Number(input.duration ?? 1)))
        return { kind: 'text', text: 'OK' }
      }
      case 'wait':
        await this.sleep(Math.min(30, Math.max(0, Number(input.duration ?? 1))) * 1000)
        return { kind: 'text', text: 'OK' }
      default:
        throw new KakaoDesktopError(`Unsupported computer action ${call.name}.`, 'action_failed')
    }
  }

  /**
   * Where a read-only click may land, by the regions of its window (the *_PX constants):
   * the main window except its title bar, rail foot and right edge (the search row's clear
   * button aside); any window's title bar; and, in windows this task opened, everything but a
   * chat window's bottom-row toolbar and Send button and its header buttons. A window it cannot
   * identify or measure is refused. Returns whether the click lands in the search field row.
   */
  private async readOnlyClick(at: [number, number], openedBefore: ReadonlySet<string> | null): Promise<boolean> {
    const win = await this.desktop.windowAt(at[0], at[1])
    if (win === null) throw refused('the window under the pointer cannot be identified')
    if (![win.x, win.y, win.width, win.height].every(Number.isFinite) || win.width <= 0 || win.height <= 0) {
      throw refused(`the size of "${win.name}" is unknown`)
    }
    const fromLeft = at[0] - win.x
    const fromTop = at[1] - win.y
    const fromRight = win.x + win.width - at[0]
    const fromBottom = win.y + win.height - at[1]
    if (isMainWindow(win)) {
      if (fromTop < TITLE_BAR_PX)
        throw refused("the main window's title bar holds its close button, which hides KakaoTalk")
      if (fromLeft < RAIL_PX) {
        if (fromBottom < RAIL_FOOT_PX)
          throw refused('the foot of the left rail holds the notification switch and settings')
        return false
      }
      const inSearchRow = fromTop >= SEARCH_ROW_TOP_PX && fromTop < SEARCH_ROW_BOTTOM_PX
      if (fromRight < RIGHT_EDGE_PX && !inSearchRow) {
        throw refused(
          "the main window's right edge holds the add-friend and new-chat buttons and the chat rows' buttons",
        )
      }
      return inSearchRow
    }
    if (fromTop < TITLE_BAR_PX) return false
    if (openedBefore === null || openedBefore.has(win.id)) {
      throw refused(
        `the click lands inside "${win.name}" below its title bar, where its message box and Send button are`,
      )
    }
    if (fromBottom < BOTTOM_ROW_PX && (fromLeft < TOOLBAR_PX || fromRight < SEND_BUTTON_PX)) {
      throw refused(
        `the click lands on the bottom row of "${win.name}", where a chat window's toolbar and Send button are`,
      )
    }
    if (fromTop < HEADER_PX && fromRight < HEADER_BUTTONS_PX) {
      throw refused(`the click lands on the header buttons of "${win.name}", where a chat window's call and menu are`)
    }
    return false
  }

  /**
   * Escape in the main window hides it: KakaoTalk keeps running in the tray, which this display
   * does not have, and every later task would see an empty screen. Escape therefore needs
   * another window to have focus, and is refused when the focused window is unknown.
   */
  private async assertMainWindowNotFocused(): Promise<void> {
    const win = await this.desktop.activeWindow()
    if (win !== null && !isMainWindow(win)) return
    throw new KakaoDesktopError(
      `Escape is refused while ${win ? 'the main KakaoTalk window' : 'an unknown window'} has focus: in the main window it hides the window. Use the X button of the popup or field instead.`,
      'action_failed',
    )
  }

  /** Typing and editing keys go only to the main window's search field, right after a click on it. */
  private async assertSearchFocused(policy: InputPolicy, what: string): Promise<void> {
    if (!policy.searchFocused) {
      throw refused(`${what} only goes to the main window's search field: click the search field first`)
    }
    const win = await this.desktop.activeWindow()
    if (win !== null && isMainWindow(win)) return
    throw refused(
      `${what} only goes to the main KakaoTalk window's search field, but the focused window is ${win ? `"${win.name}"` : 'unknown'}`,
    )
  }
}

function imageBlock(png: Buffer): Anthropic.ImageBlockParam {
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }
}

function errorResult(call: Anthropic.ToolUseBlock, message: string): Anthropic.ToolResultBlockParam {
  return {
    type: 'tool_result',
    tool_use_id: call.id,
    toolset_name: call.toolset_name ?? undefined,
    is_error: true,
    content: message,
  }
}

function parseFinish<T>(input: unknown, parser: z.ZodType<T>): T {
  const raw = (input ?? {}) as { success?: unknown; note?: unknown; result?: unknown }
  if (raw.success !== true) {
    throw new KakaoDesktopError(
      `Task not completed: ${typeof raw.note === 'string' && raw.note ? raw.note : 'no reason given'}`,
      'task_failed',
    )
  }
  const parsed = parser.safeParse(raw.result)
  if (!parsed.success) {
    throw new KakaoDesktopError(`The model returned a malformed result: ${parsed.error.message}`, 'model_error')
  }
  return parsed.data
}
