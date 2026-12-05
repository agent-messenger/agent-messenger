import { z } from 'zod'

import { ComputerAgent, isMainWindow, type AgentTask } from './computer-agent'
import type { DesktopController, DesktopWindow } from './controller'
import { toScreen } from './image'
import { loose, samePreview } from './inbox'
import { defaultDesktopLockPath, FileLock } from './lock'
import { realSleep, SendLimiter, type ActionPacer, type Sleep } from './pacing'
import {
  KakaoDesktopError,
  type KakaoDesktopChat,
  type KakaoDesktopMessage,
  type KakaoDesktopSendResult,
  type KakaoDesktopUsage,
} from './types'

const chatSchema = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description:
        "The chat name as the row shows it, digits that belong to the name included, but without the member count shown in lighter text after a group chat's name.",
    },
    members: {
      type: ['integer', 'null'],
      description: "The member count shown in lighter text after a group chat's name; null when there is none.",
    },
    last_message: { type: ['string', 'null'] },
    time: { type: ['string', 'null'] },
    unread: { type: 'integer', description: 'Number on the unread badge, 0 when there is none.' },
    kind: {
      type: 'string',
      enum: ['personal', 'group', 'channel', 'self'],
      description:
        'group: a member count is shown after the name. channel: a KakaoTalk Channel (a business account: shops, services, news). self: 나와의 채팅, your own chat, with a small round 나 badge before your name. personal: a 1:1 chat with a friend.',
    },
  },
  required: ['name', 'members', 'last_message', 'time', 'unread', 'kind'],
  additionalProperties: false,
}

/**
 * `members` is asked for so the model reports the count apart from the name, and is then dropped
 * (zod strips keys it does not list). The name is kept as reported: a name may itself end in digits
 * equal to the count ("Release 7" with 7 members), so no suffix is taken off it.
 */
const chatParser = z.object({
  name: z.string(),
  last_message: z.string().nullable(),
  time: z.string().nullable(),
  unread: z.number().int().min(0),
  kind: z.enum(['personal', 'group', 'channel', 'self']).optional(),
})

const messageSchema = {
  type: 'object',
  properties: {
    sender: { type: 'string', description: '"me" for bubbles on the right side, otherwise the sender name shown.' },
    text: {
      type: 'string',
      description:
        'Bubble text exactly as shown. For photos, files or cards, a short [photo]/[file]/[card: title] description.',
    },
    time: { type: ['string', 'null'] },
  },
  required: ['sender', 'text', 'time'],
  additionalProperties: false,
}

const messageParser = z.object({ sender: z.string(), text: z.string(), time: z.string().nullable() })

/** Bubbles read before and after a send, to tell a new bubble from an old identical one. */
const RECENT_BUBBLES = 3

const composerSchema = {
  recent: {
    type: 'array',
    items: messageSchema,
    description: `The last ${RECENT_BUBBLES} message bubbles in the chat, oldest first (fewer if the chat has fewer).`,
  },
  input_empty: { type: 'boolean', description: 'Whether the message input box is empty.' },
}

const composerParser = z.object({ recent: z.array(messageParser), input_empty: z.boolean() })

export interface KakaoDesktopClientOptions {
  limiter?: SendLimiter
  sleep?: Sleep
  pacer?: ActionPacer
  /** Serializes every task on the display across processes (`watch` and `message send`, for example). */
  lock?: FileLock
}

/**
 * The list keeps its scroll position between tasks: a read that started wherever the last one
 * stopped returned rows 14-33 as "the top 20". So it scrolls to the top before reading.
 */
function fromTheTop(limit: number): string {
  return `The list may have been left scrolled down: scroll it all the way up first. Then read the rows from the top, up to ${limit}, scrolling down as needed.`
}

/**
 * The account's own chat (나와의 채팅), whose window title is the user's profile name. It is a value
 * of its own, so no chat name selects it: a string is always a chat name, taken literally.
 */
export interface SelfChat {
  readonly self: true
}
export const SELF_CHAT: SelfChat = { self: true }
export type ChatTarget = string | SelfChat

const label = (chat: ChatTarget) => (typeof chat === 'string' ? chat : '나와의 채팅')

function openStep(chat: ChatTarget): string {
  return typeof chat !== 'string'
    ? `Open your own chat, "나와의 채팅". First close every chat window that is already open (X at its top right), so only the main window is left. Then in the Friends tab click your own profile at the top of the list (the first row, above all friends) and click the "나와의 채팅" button in the profile card. The self chat window's title is your own profile name, exactly as it is written in that first row. Set is_self_chat to true only if the window that opened after your click has that title and came from the "나와의 채팅" button.`
    : `Open the chat named "${chat}" (use the search field if it is not visible in the Chats tab; double-click the row to open it). If the Chats tab has no chat with exactly that name, it is a friend you have no 1:1 chat with yet: open it from the Friends tab instead (click the magnifier icon, not the person icon with a plus, type the name, and double-click the friend whose name is exactly "${chat}"). Set is_self_chat to true if the window that opened is your own chat (나와의 채팅, a chat with only you in it), otherwise false.`
}

/**
 * Whether a window titled `windowTitle` is the chat that was asked for. A named chat
 * needs exactly that title and must not be the self chat, whose title is the user's
 * profile name and can equal a friend's. The self chat needs the model's self-chat
 * verification, and the window must carry exactly the title seen on the verified chat.
 */
function isRequestedChat(
  chat: ChatTarget,
  seen: { chat_title: string; is_self_chat: boolean },
  windowTitle: string,
): boolean {
  return typeof chat !== 'string'
    ? seen.is_self_chat && sameChat(seen.chat_title, windowTitle)
    : !seen.is_self_chat && sameChat(chat, windowTitle)
}

/** Text in NFC with runs of whitespace as one space and none at either end. */
const norm = (s: string) => s.normalize('NFC').replace(/\s+/g, ' ').trim()

/**
 * Exact match after Unicode and whitespace normalization: `Design` never matches
 * `Design Archive`, `a b` never matches `ab`, and an empty name matches nothing.
 */
export function sameChat(target: string, seen: string): boolean {
  return norm(target) !== '' && norm(target) === norm(seen)
}

function sameWindow(a: DesktopWindow, b: DesktopWindow): boolean {
  return (
    a.id === b.id && a.name === b.name && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
  )
}

export class KakaoTalkDesktopClient {
  private readonly limiter: SendLimiter
  private readonly sleep: Sleep
  private readonly lock: FileLock

  constructor(
    private readonly agent: ComputerAgent,
    private readonly desktop: DesktopController,
    opts: KakaoDesktopClientOptions = {},
  ) {
    this.limiter = opts.limiter ?? new SendLimiter()
    this.sleep = opts.sleep ?? realSleep
    this.lock =
      opts.lock ?? new FileLock(defaultDesktopLockPath(), { waitMs: 180_000, pollMs: 1000, sleep: this.sleep })
  }

  /** Tokens and steps of every task this client ran, failed ones included. */
  get usage(): KakaoDesktopUsage {
    return this.agent.usage
  }

  private run<T>(task: AgentTask<T>) {
    return this.agent.run(task)
  }

  /**
   * Rows of the 채팅 list, newest first, from the top. With `query`, the rows the list's search
   * shows for it instead (chat names containing it), which also finds chats far down the list.
   */
  async listChats(limit = 20, query?: string): Promise<KakaoDesktopChat[]> {
    if (query !== undefined && !query.trim()) throw new KakaoDesktopError('Search query is empty.', 'invalid_option')
    const chats = await this.readChatList(
      query === undefined
        ? `Select the 전체 filter above the list. ${fromTheTop(limit)}`
        : `Click the magnifier icon at the top of the chat list, type ${JSON.stringify(query)} into the search field, and read the chat rows it shows, up to ${limit}. Then clear the search with the X next to the field.`,
    )
    return chats.slice(0, limit)
  }

  /**
   * The newest chats with an unread badge, from anywhere in the list (the 안읽음 filter shows
   * only those), up to `limit`. Reading the list does not mark anything as read.
   */
  async unreadChats(limit = 20): Promise<KakaoDesktopChat[]> {
    const chats = await this.readChatList(
      `Select the 안읽음 filter above the list, which shows only chats with an unread badge (without that filter, look through the whole list for rows with a badge). ${fromTheTop(limit)} Then select 전체 again.`,
    )
    return chats.filter((c) => c.unread > 0).slice(0, limit)
  }

  private async readChatList(what: string): Promise<KakaoDesktopChat[]> {
    const { result } = await this.lock.withLock(() =>
      this.run({
        instruction: `Show the chat list of the main KakaoTalk window: close any open chat windows with their X button, click the chat icon in the left rail, and select 채팅 at the top of the list (not 오픈채팅). If the search field above the list still holds text from an earlier task, clear it with its X. ${what} Do not open any chat.`,
        resultSchema: {
          type: 'object',
          properties: { chats: { type: 'array', items: chatSchema } },
          required: ['chats'],
          additionalProperties: false,
        },
        resultParser: z.object({ chats: z.array(chatParser) }),
        readOnly: true,
      }),
    )
    return result.chats
  }

  /** Last messages of one chat. Opening the chat marks it read, as it would for a person. */
  async readChat(chat: ChatTarget, limit = 20): Promise<KakaoDesktopMessage[]> {
    const { result } = await this.lock.withLock(() =>
      this.run({
        instruction: `${openStep(chat)} Read the last ${limit} message bubbles, oldest first, scrolling up in the chat window if needed. Then close that chat window with Escape or its X button. Report the chat name exactly as the chat window shows it, without a member count.`,
        resultSchema: {
          type: 'object',
          properties: {
            chat_title: { type: 'string' },
            is_self_chat: { type: 'boolean' },
            messages: { type: 'array', items: messageSchema },
          },
          required: ['chat_title', 'is_self_chat', 'messages'],
          additionalProperties: false,
        },
        resultParser: z.object({ chat_title: z.string(), is_self_chat: z.boolean(), messages: z.array(messageParser) }),
        readOnly: true,
        clickNewWindows: typeof chat !== 'string',
      }),
    )
    if (!isRequestedChat(chat, result, result.chat_title)) {
      throw new KakaoDesktopError(`Opened "${result.chat_title}" instead of "${label(chat)}".`, 'task_failed')
    }
    return result.messages.slice(-limit)
  }

  /**
   * Send one message. The model only finds and opens the chat and locates the
   * input box (read-only, no Enter). This code then checks that the focused X
   * window is exactly that chat (for the self chat: titled with the profile name a
   * separate task read, with no friend or chat sharing it), clicks the box and pastes
   * the text. The model must then see the text in the box; the send is recorded, the
   * box is clicked again and Enter pressed exactly once, with focus, the window under
   * the box and the pointer re-checked between steps and right before Enter. The model
   * then checks the result in that same window, which must keep focus throughout.
   */
  async sendMessage(chat: ChatTarget, text: string): Promise<KakaoDesktopSendResult> {
    if (!text.trim()) throw new KakaoDesktopError('Message text is empty.', 'invalid_option')
    if (typeof chat === 'string' && !chat.trim()) throw new KakaoDesktopError('Chat name is empty.', 'invalid_option')
    // No model call when a cap is already reached; the send is recorded right before Enter.
    this.limiter.check()
    return this.lock.withLock(() => this.submit(chat, text))
  }

  private async submit(chat: ChatTarget, text: string): Promise<KakaoDesktopSendResult> {
    const profile = typeof chat === 'string' ? null : await this.ownProfileName()
    const open = await this.run({
      instruction: `${openStep(chat)} Leave that chat open in its own, focused window. Do not type anything. Report the chat name exactly as the chat window shows it, the center of the message input box at the bottom of that chat window, whether it is empty, and the last ${RECENT_BUBBLES} message bubbles.`,
      resultSchema: {
        type: 'object',
        properties: {
          chat_title: { type: 'string' },
          is_self_chat: { type: 'boolean' },
          input_box: { type: 'array', items: { type: 'integer' }, description: '[x, y] in screenshot pixels' },
          ...composerSchema,
        },
        required: ['chat_title', 'is_self_chat', 'input_box', 'recent', 'input_empty'],
        additionalProperties: false,
      },
      resultParser: composerParser.extend({
        chat_title: z.string(),
        is_self_chat: z.boolean(),
        input_box: z.array(z.number()).length(2),
      }),
      readOnly: true,
      clickNewWindows: typeof chat !== 'string',
    })
    if (!open.result.input_empty) {
      throw new KakaoDesktopError(
        `Refusing to send: the message box of "${label(chat)}" already holds a draft, which Enter would send along.`,
        'task_failed',
      )
    }
    // The recipient check uses the real X window title, not only what the model read off the screen.
    const target = await this.desktop.activeWindow()
    if (
      target === null ||
      !isRequestedChat(chat, open.result, target.name) ||
      (profile !== null && !sameChat(profile, target.name))
    ) {
      throw new KakaoDesktopError(
        `Refusing to send: the focused window is ${target ? `"${target.name}"` : 'unknown'}, not "${label(chat)}".`,
        'task_failed',
      )
    }
    const [x, y] = toScreen([open.result.input_box[0]!, open.result.input_box[1]!], open.frame.scale, {
      width: open.frame.screenWidth,
      height: open.frame.screenHeight,
    })
    await this.assertBoxInWindow(target, [x, y], '')

    // Every send presses Enter under the display lock, so a slot free now is still free at Enter
    // and the text is never pasted only to be refused there.
    this.limiter.check()
    await this.desktop.click(x, y, 'left', 1)
    await this.sleep(500)
    await this.assertStillFocused(target, '')
    await this.desktop.typeText(text)
    await this.sleep(700)
    const pasted = ` The text may still be in the message box of "${target.name}".`
    await this.assertStillFocused(target, pasted)
    await this.assertDraftShows(target, text)
    // The send is recorded first, so nothing but the checks below runs between the last of them and
    // Enter. A send refused from here on still counts against the caps.
    await this.limiter.reserve()
    // X11 tells which top-level window has focus, not which control inside a Wine window does. So
    // the box the model just saw holding the text is clicked again right before Enter, and then
    // the window under it, the focused window and the pointer are checked once more.
    await this.assertBoxInWindow(target, [x, y], pasted)
    await this.desktop.click(x, y, 'left', 1)
    await this.assertStillFocused(target, pasted)
    const [px, py] = await this.desktop.cursorPosition()
    if (px !== x || py !== y) {
      throw new KakaoDesktopError(`Refusing to send: the pointer moved off the message box.${pasted}`, 'task_failed')
    }

    let after: z.infer<typeof composerParser>
    try {
      await this.desktop.key('Return')
      await this.sleep(1500)
      // The reading must be of the window that got Enter: it has to keep focus from before the
      // model looks until after it answers. The window is closed here, not by the model, so that
      // the second check still sees it.
      await this.assertReadingTarget(target)
      after = (
        await this.run({
          instruction: `The chat window "${target.name}" is open and focused. Report the last ${RECENT_BUBBLES} message bubbles and whether the message input box is now empty. Do not click, type or press any key, and leave the window open.`,
          resultSchema: {
            type: 'object',
            properties: composerSchema,
            required: ['recent', 'input_empty'],
            additionalProperties: false,
          },
          resultParser: composerParser,
          readOnly: true,
        })
      ).result
      await this.assertReadingTarget(target)
      // Escape closes a chat window; in the main window it would hide KakaoTalk.
      if (!isMainWindow(target)) await this.desktop.key('Escape')
    } catch (err) {
      // Enter may have reached the app even when pressing it failed: nothing from here on reads as "not sent".
      return {
        chat: target.name,
        text,
        sent: false,
        observed: null,
        unconfirmed: `Enter was pressed, but the send could not be checked (${(err as Error).message}). The message may have been posted; look at the chat before retrying.`,
      }
    }
    const last = after.recent.at(-1)
    const observed = last?.sender === 'me' ? last.text : null
    if (after.input_empty && confirmsNewBubble(text, open.result.recent, after.recent)) {
      return { chat: target.name, text, sent: true, observed }
    }
    return {
      chat: target.name,
      text,
      sent: false,
      observed,
      unconfirmed:
        'Enter was pressed, but no new bubble with this text was seen after the ones read before sending. The message may have been posted; look at the chat before retrying.',
    }
  }

  /**
   * The account's own profile name, read in a task of its own before the self chat is opened, so
   * the window that gets the text must carry a title that this separate reading produced, not only
   * the one reported with is_self_chat. The title is all X11 can check, and a friend or chat with
   * the same name has the same title, so the send is refused when such a name is found.
   */
  private async ownProfileName(): Promise<string> {
    const { result } = await this.run({
      instruction: `In the main KakaoTalk window, close any open chat windows with their X button and click the person icon (친구) in the left rail. Report the name in the first row at the top of the list, your own profile above all friends, exactly as written. Then click the magnifier icon above the list, type that name, count the friends other than you whose name is exactly that name, and clear the search with the X next to the field. Click the chat icon in the left rail, select 채팅, search that name the same way, count the chats other than your own chat (나와의 채팅) whose name is exactly that name, and clear the search. Do not open any chat or profile.`,
      resultSchema: {
        type: 'object',
        properties: {
          profile_name: { type: 'string' },
          same_name_friends: { type: 'integer' },
          same_name_chats: { type: 'integer' },
        },
        required: ['profile_name', 'same_name_friends', 'same_name_chats'],
        additionalProperties: false,
      },
      resultParser: z.object({
        profile_name: z.string(),
        same_name_friends: z.number().int().min(0),
        same_name_chats: z.number().int().min(0),
      }),
      readOnly: true,
    })
    const others = result.same_name_friends + result.same_name_chats
    if (!result.profile_name.trim() || others > 0) {
      throw new KakaoDesktopError(
        `Refusing to send to your own chat: ${others > 0 ? `${others} other friend or chat names match your profile name "${result.profile_name}", so its window title cannot tell them apart` : 'your profile name could not be read'}.`,
        'task_failed',
      )
    }
    return result.profile_name
  }

  /** Aborts unless the point reported as the input box is inside the target window, not covered by another. */
  private async assertBoxInWindow(target: DesktopWindow, [x, y]: [number, number], note: string): Promise<void> {
    const under = await this.desktop.windowAt(x, y)
    if (under !== null && under.id === target.id) return
    throw new KakaoDesktopError(
      `Refusing to send: the input box the model reported is not inside the "${target.name}" window.${note}`,
      'task_failed',
    )
  }

  /** Aborts unless the message box shows the pasted text, that is, the paste reached the composer. */
  private async assertDraftShows(target: DesktopWindow, text: string): Promise<void> {
    const { result } = await this.run({
      instruction: `The chat window "${target.name}" is focused and text was just pasted into it. Report the text in its message input box at the bottom exactly as shown, or an empty string if the box is empty. Do not click, type or press any key.`,
      resultSchema: {
        type: 'object',
        properties: { draft: { type: 'string' } },
        required: ['draft'],
        additionalProperties: false,
      },
      resultParser: z.object({ draft: z.string() }),
      readOnly: true,
    })
    if (sameText(text, result.draft)) return
    throw new KakaoDesktopError(
      `Refusing to send: the message box of "${target.name}" does not show the pasted text, so the paste went to another control. Enter was not pressed; the text may be in another field of that window.`,
      'task_failed',
    )
  }

  /** Aborts when another window took focus or the chat window moved since it was verified. */
  private async assertStillFocused(target: DesktopWindow, note: string): Promise<void> {
    const moved = await this.focusMove(target)
    if (moved !== null) throw new KakaoDesktopError(`Refusing to send: ${moved}.${note}`, 'task_failed')
  }

  /** Aborts the check after Enter when the window it reads may not be the chat that got the text. */
  private async assertReadingTarget(target: DesktopWindow): Promise<void> {
    const moved = await this.focusMove(target)
    if (moved !== null) throw new KakaoDesktopError(`${moved}, so the chat could not be read`, 'task_failed')
  }

  /** How focus left the verified window, or null while it still has focus where it was. */
  private async focusMove(target: DesktopWindow): Promise<string | null> {
    const now = await this.desktop.activeWindow()
    if (now !== null && sameWindow(target, now)) return null
    return `focus moved from "${target.name}" to ${now ? `"${now.name}"` : 'no window'}`
  }
}

/**
 * True when the chat gained one bubble, ours with this text: the bubbles before it are the
 * last ones seen before sending, so an old identical bubble never counts as the new one. The
 * two lists are separate readings of the screen, so bubbles are compared the way the ledger
 * compares previews (samePreview: a letter misread, emoji as boxes, a cut-off long bubble), and
 * the model may report fewer bubbles the second time. At least one earlier bubble must line up
 * unless the chat was empty.
 */
export function confirmsNewBubble(text: string, before: KakaoDesktopMessage[], after: KakaoDesktopMessage[]): boolean {
  const prior = before.slice(-RECENT_BUBBLES)
  const now = after.slice(-RECENT_BUBBLES)
  const last = now.at(-1)
  if (last === undefined || last.sender !== 'me' || !sameText(text, last.text)) return false
  const earlier = now.slice(0, -1)
  if (earlier.length === 0 && prior.length > 0) return false
  // A reading that is itself the end of the earlier one is what an unchanged chat looks like, as
  // when every bubble read is an identical copy of this text.
  return endsWith(prior, earlier) && !endsWith(prior, now)
}

function endsWith(list: KakaoDesktopMessage[], tail: KakaoDesktopMessage[]): boolean {
  const start = list.length - tail.length
  return start >= 0 && tail.every((m, i) => sameBubble(m, list[start + i]!))
}

function sameBubble(a: KakaoDesktopMessage, b: KakaoDesktopMessage): boolean {
  const sender = a.sender === 'me' || b.sender === 'me' ? a.sender === b.sender : samePreview(a.sender, b.sender)
  return sender && samePreview(a.text, b.text)
}

/**
 * The bubble or draft read shows the text sent: misread a little, or cut off but not short. Text of
 * only emoji or punctuation has no letters to compare loosely, so it must be read exactly.
 */
function sameText(sent: string, read: string): boolean {
  if (loose(sent) === '') return norm(sent) !== '' && norm(read) === norm(sent)
  return samePreview(sent, read) && loose(read).length >= Math.min(loose(sent).length, 10)
}
