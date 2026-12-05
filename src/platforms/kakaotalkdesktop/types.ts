export type KakaoDesktopErrorCode =
  | 'missing_binary'
  | 'display_unavailable'
  | 'screenshot_failed'
  | 'action_failed'
  | 'model_refused'
  | 'model_error'
  | 'step_limit'
  | 'task_failed'
  | 'rate_limited'
  | 'ledger_unreadable'
  | 'busy'
  | 'confirmation_required'
  | 'invalid_option'
  | 'kakao_desktop_error'

export class KakaoDesktopError extends Error {
  code: KakaoDesktopErrorCode
  suggestion?: string

  constructor(message: string, code: KakaoDesktopErrorCode = 'kakao_desktop_error', extra?: { suggestion?: string }) {
    super(message)
    this.name = 'KakaoDesktopError'
    this.code = code
    this.suggestion = extra?.suggestion
  }

  toJSON(): { error: string; code: KakaoDesktopErrorCode; suggestion?: string } {
    return {
      error: this.message,
      code: this.code,
      ...(this.suggestion ? { suggestion: this.suggestion } : {}),
    }
  }
}

/**
 * personal = 1:1, group = several people (member count shown), channel = KakaoTalk Channel (business),
 * self = 나와의 채팅. Open chats (오픈채팅) are not in the list: with 오픈채팅 목록 분리 on, the app keeps
 * them under their own 오픈채팅 tab, as the phone app does.
 */
export type KakaoDesktopChatKind = 'personal' | 'group' | 'channel' | 'self'

/** A chat row as read off the KakaoTalk chat list. */
export interface KakaoDesktopChat {
  name: string
  last_message: string | null
  time: string | null
  unread: number
  kind?: KakaoDesktopChatKind
}

/** A message bubble as read off an open chat window. */
export interface KakaoDesktopMessage {
  /** `me` for bubbles on the right (sent by this account), otherwise the sender name shown. */
  sender: string
  text: string
  time: string | null
}

export interface KakaoDesktopSendResult {
  chat: string
  text: string
  /** True only when a new bubble with the text was seen after Enter. */
  sent: boolean
  /**
   * The last bubble of the chat as the agent read it after Enter, when this account sent it;
   * null when another sender's bubble is last or the chat could not be read. When `sent` is false
   * it can be an older bubble of this account.
   */
  observed: string | null
  /**
   * Set when `sent` is false. Enter was pressed, so the message may have been posted:
   * check the chat before retrying.
   */
  unconfirmed?: string
}

export interface KakaoDesktopUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  steps: number
  actions: number
}

/** The screenshot frame the result's coordinates refer to. */
export interface KakaoDesktopFrame {
  scale: number
  screenWidth: number
  screenHeight: number
}

export interface KakaoDesktopRunResult<T> {
  result: T
  usage: KakaoDesktopUsage
  frame: KakaoDesktopFrame
}
