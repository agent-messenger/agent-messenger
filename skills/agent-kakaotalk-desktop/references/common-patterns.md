# Common Patterns

## Overview

Typical workflows for an agent using `agent-kakaotalk-desktop`. Every example uses made-up chats and messages. The CLI reads the screen, so each step takes 30 to 90 seconds; plan for few, deliberate calls.

Patterns 3 to 5 use the HTTP API (`serve`), because the inbox ledger behind `changed`, `new`, `unreported` and `gap` lives in the server. The plain CLI commands don't write it.

## Pattern 1: Find a chat by search

**Use case**: the chat you need is far down the list, or you only know part of its name.

```bash
agent-kakaotalk-desktop chat list --query "꽃집"
```

`chat list` normally reads the 채팅 list from its top, newest first, so an old chat can fall outside `--limit`. With `--query` the CLI uses the list's own search field and returns the rows it shows, which are the chats whose names contain the text. It then clears the search again. The query must not be blank, and it can't be combined with `--unread`.

Use the row's `name` as the `<chat>` argument afterwards. A group's member count is reported apart from the name and is not part of it; digits that belong to the name stay (`Release 7` with 7 members is `Release 7`).

The model's clicks and typing in these reads are limited by the CLI. In the main window it may click the search field's row, including the field's clear button at the right edge, and type there right after such a click. Typing is refused again after Tab, Up, Down, Page Up, Page Down or Escape until the field is clicked again. The rest of the main window's right edge (the add-friend and new-chat buttons above the search row, the chat rows' buttons below it), its title bar and the foot of its left rail are refused.

## Pattern 2: List unread chats

**Use case**: see what needs attention without opening anything.

```bash
agent-kakaotalk-desktop chat list --unread
```

This uses the 안읽음 filter, so it covers the whole list, not just the top. Reading the list marks nothing as read. The unread numbers are the PC app's: it counts only messages that reached it, so for a backlog from before its first login they can be lower than on the phone.

## Pattern 3: Notice that a chat changed

**Use case**: a planner agent polls `POST /chats` and wants to know which chats have something new.

```bash
curl -s -X POST localhost:8787/chats -H "Authorization: Bearer $TOKEN" -d '{"unread":true}'
```

Each row carries `changed`. The server compares the row with the one it stored on the previous list read: `changed` is true when the **unread count went up**, or when the **last-message preview is different and the row shows a new clock time**. A different preview alone isn't enough, because the model reads the same preview a little differently on each look. The time label never sets `changed` by itself, because the list turns "오후 3:50" into "어제" and then a date as days pass without anything new happening; "어제" or a date never counts as a new clock time.

Limits to plan for:

- A chat seen for the first time is `changed` only if it has unread messages.
- Previews are compared loosely (a letter misread, emoji, punctuation, a cut-off long preview), so a tiny edit of the same message is not a change.
- A new message with the same preview as the last one, and no new badge, is not detected. Neither is a chat whose unread count only dropped.
- A new message in the same minute as the previous one, without a higher unread count, is not detected: its preview differs, but the clock time does not.
- A preview of only emoji or punctuation is never the same as one with letters.
- Every `/chats` call stores the rows it read, so `changed` means "since the previous call", whoever made it.

## Pattern 4: Read what is new, then acknowledge it

**Use case**: report new messages to the owner once, without repeating them.

```bash
# Open the chat and read its last messages
curl -s -X POST localhost:8787/messages -H "Authorization: Bearer $TOKEN" \
  -d '{"chat":"스터디 모임","limit":20}'

# After the owner was told about everything in `unreported`
curl -s -X POST localhost:8787/ack -H "Authorization: Bearer $TOKEN" -d '{"chat":"스터디 모임"}'
```

The response has `data` (what was read, oldest first) and, beside it, `new`, `unreported` and `gap`.

- `new` is what this read added to the ledger.
- `unreported` is everything stored after the last `/ack`, oldest first. It can include earlier reads, so report from `unreported`, not from `new`.
- `gap: true` means the read could not be matched to what the ledger already held, so messages in between may be missing and the whole read was stored. It happens when more messages arrived than `limit` covers, and also when the ledger's last three messages appear more than once in the read (a repeated short reply can't be told from the stored one). In the second case a few bubbles may be stored twice.
- If `gap` is true, say so to the owner, or read again with a bigger `limit`.
- Only `/ack` moves the reported cursor. Reading never does.

The ledger keeps the last 500 messages per chat. Past that the oldest drop, and the cursor moves back with them, so a backlog of more than 500 unreported messages loses its oldest ones. `POST /ledger` with `{"chat": "스터디 모임"}` shows what is stored without reading the screen.

Names that differ only in emoji or in a trailing `...` share one ledger, and a name made of only emoji keeps its own text. Your own chat has no ledger: `POST /messages` with `self: true` returns only `data` and `usage`.

## Pattern 5: Send a message and check it went through

**Use case**: post one message and know whether it arrived.

```bash
agent-kakaotalk-desktop message send "독서 모임" "내일 7시에 만나요" --yes
agent-kakaotalk-desktop message send --self "테스트" --yes   # the account's own chat
```

The model only opens the chat, finds the message box and reads the last few bubbles. The CLI does the rest:

1. The focused X window's title must be **exactly** the chat name (a chat named `독서 모임 시즌2` never matches `독서 모임`). The message box must be empty.
2. It clicks the box and pastes the text. The model then has to see that text in the box.
3. It records the send against the caps, clicks the box again, checks the window under it, the focused window and the pointer, and presses Enter **once**. If anything is off, it stops before Enter (the send still counts against the caps).
4. The model reads the chat again in the same window, which must have focus before and after the reading; otherwise the send is reported as unconfirmed. The send counts as confirmed when a new bubble with the text appeared after the bubbles seen before. Text of only emoji or punctuation has to be read back exactly. The CLI then closes the chat window.

The account's own chat is chosen with `--self` (or `self: true` over HTTP), never by a name. Its window is titled with the account's profile name, so the CLI reads that name in a separate task first, and refuses to send when a friend or chat has the same name, because the title could not tell them apart.

Exit codes: 0 when the new bubble was seen, 2 when Enter was pressed but nothing could be confirmed (look at `unconfirmed`, and read the chat before retrying), 1 on an error before Enter. Over HTTP the same unconfirmed case is a 409 with `data.sent: false`, deliberately not a 5xx so clients don't retry on their own.

## Pattern 6: Watch for new messages

**Use case**: stream new messages as they arrive.

```bash
agent-kakaotalk-desktop watch --interval 30
agent-kakaotalk-desktop watch --peek --once
```

Every tick takes a screenshot and compares a small grayscale fingerprint with the last one, with no model call. The model is called on the first tick, when the screen changed, and on every 20th tick (the heartbeat, `--heartbeat`). Each event is one JSON line: `unread`, `message`, `overflow` (more unread than the 10 read per chat; the older ones were marked read unreported) or `error`. `--peek` reports unread rows without opening any chat.
