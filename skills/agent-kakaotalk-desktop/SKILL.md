---
name: agent-kakaotalk-desktop
description: Interact with KakaoTalk through the official desktop app under Wine, driven by Claude computer use - list chats, read messages, send, watch for new messages, serve an HTTP API
version: 2.43.0
allowed-tools: Bash(agent-kakaotalk-desktop:*)
metadata:
  openclaw:
    requires:
      bins:
        - agent-kakaotalk-desktop
    install:
      - kind: node
        package: agent-messenger
        bins: [agent-kakaotalk-desktop]
---

# Agent KakaoTalk Desktop

A CLI that operates the **official KakaoTalk Windows app** the way a person does. The app runs under Wine on a headless X display (the Docker image in `docker/kakaotalk-desktop`), and Claude computer use looks at the screen, clicks, scrolls and reads. It does not speak the LOCO protocol, so it is not the same thing as `agent-kakaotalk`. Use it when the protocol client is not an option for an account.

## Key Concepts

- **One model loop per task.** Every command except `screenshot` and `doctor` takes screenshots of the **whole X display** and sends them to Anthropic. Run nothing but KakaoTalk on that display.
- **Display.** `--display`, else `$KAKAOTALK_DESKTOP_DISPLAY`, else `:99`. Never `$DISPLAY`.
- **Chat name.** The chat's name exactly as the chat window's title shows it, taken literally. Your own chat (나와의 채팅) is chosen with `--self`, not by a name.
- **Slow.** A command that drives the app takes 30 to 90 seconds. Run one at a time: a lock file in the config directory makes concurrent commands wait, then fail with `busy`.
- **Real account.** Sends post from a real person's account and are rate-limited (10 per hour, 40 per day, 20 seconds apart).

## Quick Start

```bash
# Check the display, X tools and Claude credentials
agent-kakaotalk-desktop doctor

# Chats (read-only, nothing is marked read)
agent-kakaotalk-desktop chat list --limit 20
agent-kakaotalk-desktop chat list --unread
agent-kakaotalk-desktop chat list --query "꽃집"

# Read the last messages of a chat (opens it, so it is marked read)
agent-kakaotalk-desktop message list "꽃집" --limit 20

# Send (needs --yes)
agent-kakaotalk-desktop message send "꽃집" "안녕하세요" --yes
agent-kakaotalk-desktop message send --self "테스트" --yes

# New messages as JSON lines
agent-kakaotalk-desktop watch --interval 30
```

## Setup

Log in once over VNC in the container, then turn on **설정 → 채팅 → 오픈채팅 목록 분리** so open chats don't fill the top of the chat list. Claude credentials resolve in this order: `ANTHROPIC_API_KEY`, then `CLAUDE_CODE_OAUTH_TOKEN` (a Claude Code subscription token from `claude setup-token`, which beats `ANTHROPIC_AUTH_TOKEN`), then the SDK's own resolution (`ANTHROPIC_AUTH_TOKEN`, an `ant auth login` profile, or workload identity federation). The full setup is in the [CLI reference](https://github.com/agent-messenger/agent-messenger/blob/main/docs/content/docs/cli/kakaotalk-desktop.mdx).

### Agent Behavior (MANDATORY)

- **Never send without the user's approval** of the exact chat and text. `message send` refuses without `--yes`; do not add it on your own.
- When a command fails, run `agent-kakaotalk-desktop doctor` and act on its output instead of retrying blindly. A missing credential shows as `ok: false` on the `anthropic credentials` check; it does not change doctor's exit code.
- If a send exits 2 (or `/send` answers 409), Enter was pressed but no new bubble was seen. The message may be posted. Read the chat before sending again.
- Do not ask the user for tokens or passwords in chat.

## Commands

- `doctor [--display]` checks `xdotool`, `xclip`, `xprop`, `xwininfo`, ImageMagick, the display and credentials.
- `screenshot <path> [--scaled]` saves the display. No model call.
- `chat list [--limit n] [--unread | --query text]`. `--query` and `--unread` can't be combined, and a blank query is an error.
- `message list <chat> | --self [--limit n]` reads the last messages, oldest first.
- `message send <chat> <text> | --self <text> --yes` sends one message. Exit 0 when the new bubble was seen, 2 when it could not be confirmed, 1 on an error before Enter.
- `watch [--interval s] [--heartbeat ticks] [--chat name...] [--peek] [--once]` prints JSON lines: `unread`, `message`, `overflow`, `error`.
- `serve [--port] [--host] [--allow-send]` serves an HTTP API for another agent. It needs `KAKAOTALK_DESKTOP_SERVE_TOKEN` (32 or more characters).

Common options: `--display`, `--model` (default `claude-haiku-5-5`, or `$KAKAOTALK_DESKTOP_MODEL`), `--max-steps` (default 20), `--verbose`, `--pretty` (not on `watch`).

## Output Format

JSON by default; `--pretty` indents. Chat rows are `{name, last_message, time, unread, kind}` with `kind` one of `personal`, `group`, `channel`, `self`. Messages are `{sender, text, time}`, with `sender: "me"` for your own bubbles. A send returns `{chat, text, sent, observed, unconfirmed?}`.

## Error Handling

Errors are JSON with a `code` and often a `suggestion`.

| Code | Meaning | Action |
| --- | --- | --- |
| `missing_binary` | an X tool is not installed | Run `doctor`; use the Docker image. |
| `screenshot_failed` | the display can't be reached | Check `--display` and that Xvfb is running. |
| `action_failed` | a UI action failed or a read-only task tried a refused action | Retry once; if it repeats, look at `screenshot`. |
| `model_refused`, `model_error`, `step_limit` | the model declined, returned a malformed result, or ran out of steps | Retry once, or raise `--max-steps`. |
| `task_failed` | wrong or unfocused chat, a draft already in the box, chat not found, not logged in | Check the chat name and look at the app over VNC. |
| `rate_limited` | a send cap was hit | Wait; do not retry in a loop. |
| `ledger_unreadable` | the send ledger can't be read | Fix the file; sending stays off until then. |
| `busy` | another process holds the desktop lock | Wait for it to finish. |
| `confirmation_required` | `message send` without `--yes` | Get the user's approval first. |
| `invalid_option` | a bad option or argument | Fix the command. |

## References

- [Common patterns](references/common-patterns.md): finding chats, unread lists, change detection, reading new messages, ack, and how a send is verified.
