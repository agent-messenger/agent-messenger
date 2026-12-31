---
name: agent-kakaotalk
description: Interact with KakaoTalk - send messages, read chats, manage conversations
version: 2.45.1
allowed-tools: Bash(agent-kakaotalk:*)
metadata:
  openclaw:
    requires:
      bins:
        - agent-kakaotalk
    install:
      - kind: node
        package: agent-messenger
        bins: [agent-kakaotalk]
---

# Agent KakaoTalk

A TypeScript CLI tool that enables AI agents and humans to interact with KakaoTalk through a simple command interface. Features sub-device login that keeps your desktop app running.

## Key Concepts

Before diving in, a few things about KakaoTalk's architecture:

- **LOCO protocol** = KakaoTalk's binary messaging protocol. The CLI handles this internally — you never interact with it directly.
- **Chat rooms** = conversations (1:1, group, or open chat). Referenced by numeric chat ID.
- **Device slots** = KakaoTalk allows one phone + one PC + one tablet session. The CLI registers as a **tablet** by default to avoid kicking your desktop app.
- **Sub-device** = a secondary device (PC or tablet). The CLI logs in as a sub-device, so your phone session is never affected.
- **Passcode verification** = when registering a new device, KakaoTalk displays a code on screen that you confirm on your phone.
- **Log ID** = a unique numeric identifier for each message, used for pagination.

## Quick Start

```bash
# Login (registers as sub-device, desktop app stays running)
agent-kakaotalk auth login

# List chat rooms
agent-kakaotalk chat list

# Send a message
agent-kakaotalk message send <chat-id> "Hello from AI agent!"

# List messages in a chat
agent-kakaotalk message list <chat-id>

# Show your identity
agent-kakaotalk whoami
```

## Authentication

Registers the CLI as a sub-device (tablet slot by default). Your desktop app keeps running.

```bash
agent-kakaotalk auth login
```

In interactive mode, this prompts for email and password. On macOS and Windows, the CLI first tries to extract cached credentials from the desktop app so you may not need to type anything. On Linux there is no desktop app, so always pass credentials explicitly via `--email` and `--password` (or `--password-file`).

For AI agents (non-interactive), provide credentials via flags:

```bash
agent-kakaotalk auth login --email user@example.com --password mypass
```

**Device registration flow**: On first login, KakaoTalk requires device verification:
1. The CLI requests a passcode from KakaoTalk's server
2. A numeric code is displayed — enter it on your phone when prompted
3. The CLI polls until you confirm on your phone
4. Login completes automatically after confirmation

**IMPORTANT**: NEVER guide the user to open a web browser, use DevTools, or manually copy tokens. Always use `agent-kakaotalk auth login`.

### Agent Behavior (MANDATORY)

When a command fails because no account is configured, the agent MUST drive the auth flow itself:

**Step 1: Check auth status**

```bash
agent-kakaotalk auth status
```

If authenticated → retry the original command.

**Step 2: Login (registers as sub-device — desktop app stays running)**

```bash
agent-kakaotalk auth login
```

The CLI auto-extracts the email (and password if available) from the desktop app. On fresh installs, the CLI may prompt for the KakaoTalk password once (one-time device registration). After registration, the password is never needed again.

Possible responses:

- `{"authenticated": true, ...}` → Success. Retry original command.
- `{"next_action": "confirm_on_phone", "passcode": "1234", ...}` → Tell the user to enter the displayed code on their phone. The CLI is polling — wait for it to complete, then the login will finish automatically.
- `{"next_action": "choose_device", ...}` → Tablet slot is occupied. Ask user which slot to use, then re-run with `--device-type pc --force` or `--device-type tablet --force`.
- `{"error": "bad_credentials", ...}` → Wrong email or password. Ask the user to provide their credentials manually via `--email` and `--password` flags.
- `{"next_action": "run_interactive", ...}` → One-time device registration. On macOS/Windows, the CLI normally shows a native password dialog automatically. This response only appears in headless environments where no GUI or TTY is available. Ask the user to run `agent-kakaotalk auth login` in any terminal. Do **NOT** ask for the password in chat.

Alternatively, use `--password-file`:

```bash
agent-kakaotalk auth login --password-file /tmp/.kakao-pw
```

The `--password-file` flag reads the password from the file and **deletes the file immediately after reading**. The password never appears in chat, shell history, or process list.

**Step 3: Retry the original command**
After successful auth, immediately execute whatever the user originally asked for.

### Device Slots

KakaoTalk allows these simultaneous sessions:
- **Phone** (always active, never affected by the CLI)
- **PC** — will kick KakaoTalk desktop if the CLI uses this slot
- **Tablet** (default) — safe if you don't use a tablet for KakaoTalk

```bash
# Default: tablet slot (safe for most users)
agent-kakaotalk auth login

# Use PC slot instead (kicks desktop app)
agent-kakaotalk auth login --device-type pc

# Force login even if slot is occupied
agent-kakaotalk auth login --device-type tablet --force
```

## Multi-Account

KakaoTalk supports multiple accounts. Each login stores credentials separately, keyed by user ID.

### Listing Accounts

```bash
agent-kakaotalk auth list
agent-kakaotalk auth list --pretty
```

### Switching Accounts

```bash
agent-kakaotalk auth use <account-id>
```

### Using a Specific Account

All data commands accept `--account <id>` to use a specific account without switching the default:

```bash
agent-kakaotalk chat list --account 1234567890
agent-kakaotalk message list <chat-id> --account 1234567890
agent-kakaotalk message send <chat-id> "Hello" --account 1234567890
```

Without `--account`, commands use the current (default) account.

## Memory

The agent maintains a `~/.config/agent-messenger/MEMORY.md` file as persistent memory across sessions. This is agent-managed — the CLI does not read or write this file. Use the `Read` and `Write` tools to manage your memory file.

### Reading Memory

At the **start of every task**, read `~/.config/agent-messenger/MEMORY.md` using the `Read` tool to load any previously discovered chat IDs, friend names, and preferences.

- If the file doesn't exist yet, that's fine — proceed without it and create it when you first have useful information to store.
- If the file can't be read (permissions, missing directory), proceed without memory — don't error out.

### Writing Memory

After discovering useful information, update `~/.config/agent-messenger/MEMORY.md` using the `Write` tool. Write triggers include:

- After discovering chat IDs and participant names (from `chat list`)
- After discovering your own user ID (from `auth status`)
- After the user gives you an alias or preference ("call this the work chat", "my group chat with Alice is X")
- After discovering chat structure (group chats, 1:1 chats)

When writing, include the **complete file content** — the `Write` tool overwrites the entire file.

### What to Store

- Chat IDs with participant names or display names
- Your own user ID
- User-given aliases ("work chat", "family group")
- Commonly referenced chat IDs
- Any user preference expressed during interaction

### What NOT to Store

Never store tokens, passwords, credentials, or any sensitive data. Never store full message content (just IDs and chat context). Never store OAuth tokens or device UUIDs.

### Handling Stale Data

If a memorized chat ID returns an error, remove it from `MEMORY.md`. Don't blindly trust memorized data — verify when something seems off. Prefer re-listing over using a memorized ID that might be stale.

### Format / Example

```markdown
# Agent Messenger Memory

## KakaoTalk Account

- User ID: `1234567890`
- Device type: tablet

## Chat Rooms

- `9876543210` — Work group chat (Alice, Bob, Charlie)
- `1111111111` — 1:1 with Alice
- `2222222222` — Family group

## Aliases

- "work" → `9876543210` (Work group chat)
- "alice" → `1111111111` (1:1 with Alice)

## Notes

- User prefers --pretty output
- Work chat is the most frequently used
```

> Memory lets you skip repeated `chat list` calls. When you already know a chat ID from a previous session, use it directly.

## Commands

### Auth Commands

```bash
# Login as sub-device (recommended)
agent-kakaotalk auth login
agent-kakaotalk auth login --email <email> --password <password>
agent-kakaotalk auth login --device-type pc --force
agent-kakaotalk auth login --debug

# Check auth status
agent-kakaotalk auth status

# Remove stored credentials
agent-kakaotalk auth logout
agent-kakaotalk auth logout --account <account-id>

# List all stored accounts
agent-kakaotalk auth list
agent-kakaotalk auth list --pretty

# Switch the current account
agent-kakaotalk auth use <account-id>

# Check status of specific account
agent-kakaotalk auth status --account <account-id>

# Renew an expired access token (no password or phone needed)
agent-kakaotalk auth refresh
agent-kakaotalk auth refresh --account <account-id>

# Remove specific account
agent-kakaotalk auth logout --account <account-id>
```

### Whoami Command

```bash
# Show current authenticated user
agent-kakaotalk whoami
agent-kakaotalk whoami --pretty
agent-kakaotalk whoami --account <account-id>
```

Output includes:
- `user_id` — your KakaoTalk user ID
- `nickname` — your display name
- `profile_image_url` — profile image thumbnail URL
- `original_profile_image_url` — original profile image URL
- `status_message` — your status message
- `account_display_id` — your KakaoTalk ID (may be null if not set)
- `background_image_url` — background image URL
- `original_background_image_url` — original background image URL
- `fullname` — real name (may be null)
- `account_email` — account email (may be null)
- `pstn_number` — phone number (may be null)
- `email_verified` — whether email is verified (may be null)

### Chat Commands

```bash
# List all chat rooms (sorted by most recent activity)
agent-kakaotalk chat list
agent-kakaotalk chat list --pretty
agent-kakaotalk chat list --account <account-id>
agent-kakaotalk chat list --account <account-id> --pretty

# Resolve user-set room titles via CHATINFO (one extra LOCO call per chat;
# slower, but matches the room name shown in the official KakaoTalk app)
agent-kakaotalk chat list --resolve-titles

# Search for a chat by member name
agent-kakaotalk chat list --search "Alice"

# Search by room title as well as member names (looks up the title of every
# room on the account, 5 at a time)
agent-kakaotalk chat list --search "Project Standup" --resolve-titles
```

Output includes:
- `chat_id` — numeric chat room ID
- `type` — chat type (1:1, group, open chat)
- `display_name` — comma-separated member names
- `title` — user-set room title (only populated with `--resolve-titles`; otherwise `null`). For open chats (`OM` / `OD`) without a user-set title, falls back to the OpenLink room name (one extra `INFOLINK` LOCO call per such chat).
- `active_members` — number of active members
- `unread_count` — unread message count
- `last_message` — most recent message preview, including `author_name` when the sender's nickname is known from the chat list (otherwise `null`)

### Chat Open (KakaoTalk Channel)

```bash
# Add a KakaoTalk Channel and print its 1:1 chat room (PlusChat).
# --channel takes the _xxxx id from the channel URL (pf.kakao.com/_xxxx) or the channel's numeric user ID.
agent-kakaotalk chat open --channel _xxxx
agent-kakaotalk chat open --channel _xxxx --pretty
agent-kakaotalk chat open --channel _xxxx --account <account-id>
```

Output (JSON by default; `--pretty` pretty-prints the same JSON):

```json
{ "chat_id": "4990167734483578", "channel_user_id": "380397817", "channel_name": "Snapsun" }
```

Use `chat_id` with `message send` / `message list` like any other room. The room is created by adding the channel, exactly as tapping "Add channel" in the app does: the account becomes a subscriber and may receive the channel's messages (block the channel in the app to undo). Opening an already-added channel returns the same room. The channel is looked up through its public profile before anything is added, so a regular user's ID is rejected (`channel_not_found`) instead of being added as a friend. Uses HTTPS only, no LOCO login.

### Chat Leave

```bash
# Leave a chat room (works on 1:1, group, open, and PlusChat rooms)
agent-kakaotalk chat leave <chat-id>
agent-kakaotalk chat leave <chat-id> --pretty
agent-kakaotalk chat leave <chat-id> --account <account-id>
```

Output (JSON by default; `--pretty` pretty-prints the same JSON):

```json
{ "success": true, "status_code": 0, "chat_id": "9876543210" }
```

The process exits non-zero when `success` is `false`.

### Member Commands

```bash
# List all members of a chat room (read-only: CHATINFO + GETMEM, each read twice)
agent-kakaotalk member list <chat-id>
agent-kakaotalk member list <chat-id> --pretty
agent-kakaotalk member list <chat-id> --account <account-id>

# Return what could be read even if it is not confirmed complete
agent-kakaotalk member list <chat-id> --allow-partial

# Opt in to entering the room (CHATONROOM) when the read-only list is incomplete
agent-kakaotalk member list <chat-id> --allow-room-entry
agent-kakaotalk member list <chat-id> --allow-room-entry --allow-partial
```

By default `member list` fails (non-zero exit, error on stderr) unless the
member records match the chat's active member count and stay stable across
both reads. In some large open chats GETMEM returns fewer records than the
active member count, and members may also join or leave while the list is
read; either way the default command fails rather than returning an
incomplete list.

- `--allow-partial` prints a snapshot object instead of a bare array, and
  returns it even when it is incomplete:

  ```json
  {
    "chat_id": "9876543210",
    "active_members": 1414,
    "members": [{ "user_id": "1234567890", "nickname": "Alice", "...": "..." }],
    "complete": false,
    "consistency_basis": "stable_double_read_chatinfo_getmem",
    "incomplete_reason": "member_count_mismatch"
  }
  ```

  `incomplete_reason` is `member_count_mismatch` (reads were stable but the
  returned member set or count does not match the active roster, e.g. a
  displayed member ID is missing) or `membership_changed` (the reads
  disagreed, e.g. someone joined or left). It is absent when `complete` is
  `true`. Always check `complete` before treating the list as the full roster.
- `--allow-room-entry` lets an incomplete read-only list be filled from the
  room's member id list (`CHATONROOM`), resolving ids GETMEM did not return
  with `MEMBER` (100 ids per request). Output stays a bare array unless
  `--allow-partial` is also given; `consistency_basis` is then
  `chatonroom_ids_member_batch`. **Side effect**: `CHATONROOM` is the
  room-entry command and can advance this account's unread state for the
  chat (the chat may show as read). It is only sent when the read-only list
  is incomplete.

**Agent rule**: Do not pass `--allow-room-entry` unless the user accepts that
the chat may be marked as read. Use `--allow-partial` when a best-effort
roster is enough, and never treat a `complete: false` result as the full
member list (for example, to decide that someone is not in the chat).

Each member includes:
- `user_id` — numeric user ID (string for safety)
- `nickname` — display name in this chat (open chats may differ from the user's main Kakao nickname)
- `profile_image_url`, `full_profile_image_url`, `original_profile_image_url`
- `status_message`, `country_iso`
- `user_type` — KakaoTalk's user type (100 = friend, 1000 = open profile, etc.); `null` when the server omits the field
- `open_token`, `open_profile_link_id`, `open_permission` — open-chat-only fields (`null` for normal chats; `open_permission` is 1=OWNER, 2=NONE, 4=MANAGER, 8=BOT)

> **SDK-only**: `KakaoTalkClient.getMembersByIds(chatId, userIds)` is available for the >100-member case where you already have specific user IDs to resolve (typically from a CHATONROOM `mi` array). It is not exposed as its own CLI command; `member list --allow-room-entry` uses it internally. Use `agent-kakaotalk member list` for the common case.

### Open Chat Moderation (Kick)

Open chats (오픈채팅) only. The account must be the room's host or a co-host. The open chat link ID is resolved from the chat ID automatically; regular chats fail with `Chat <chat-id> is not an open chat` before any moderation packet is sent. Only `member kick` (`KICKMEM`) has been used against a live server; the `member kick-list` (`KLSYNC`) and `member unkick` (`KLDELITEM`) request shapes and the kick-list response fields are unverified.

```bash
# Preview only: without --force, prints a warning and exits 1 without connecting
agent-kakaotalk member kick <chat-id> <user-id>

# Kick a member (IRREVERSIBLE — also blocks them from rejoining via the link)
agent-kakaotalk member kick <chat-id> <user-id> --force
agent-kakaotalk member kick <chat-id> <user-id> --force --pretty
agent-kakaotalk member kick <chat-id> <user-id> --force --account <account-id>

# List members on the room's kick list (blocked from rejoining)
agent-kakaotalk member kick-list <chat-id>
agent-kakaotalk member kick-list <chat-id> --pretty
agent-kakaotalk member kick-list <chat-id> --account <account-id>

# Remove a member from the kick list so they can rejoin (does not re-add them)
agent-kakaotalk member unkick <chat-id> <user-id>
agent-kakaotalk member unkick <chat-id> <user-id> --pretty
agent-kakaotalk member unkick <chat-id> <user-id> --account <account-id>
```

Get `<user-id>` from `member list` (`user_id`) or from `message list` (`author_id`).

`member kick` without `--force`:

```json
{
  "warning": "Kicking is irreversible and blocks the member from rejoining. Use --force to confirm.",
  "action": "kick",
  "chat_id": "9876543210",
  "user_id": "1234567890"
}
```

`member kick --force` and `member unkick`:

```json
{ "success": true, "status_code": 0, "chat_id": "9876543210", "user_id": "1234567890" }
```

`member kick-list`:

```json
{
  "success": true,
  "status_code": 0,
  "chat_id": "9876543210",
  "members": [{ "user_id": "1234567890", "nickname": "Alice", "chat_id": "9876543210", "kicked_at": null }]
}
```

- `nickname`, `chat_id`, `kicked_at` are `null` when the server omits them.
- When the server rejects the request (for example, the account is not the host or a co-host), the output has `success: false` and the server's non-zero `status_code`, and the process exits non-zero. `kick-list` returns an empty `members` array in that case.
- If a successful `kick-list` response has no `kickMembers` array, the command fails with `get_kick_list_failed` instead of reporting an empty list, because the response shape is unverified.

**Agent rule**: Never pass `--force` to `member kick` unless the user explicitly asked to kick that specific member. Confirm the target with `member list` first.

### Message Commands

Uncertain sends are not automatically replayed by default. `delivery_unknown`
means the message may already have been delivered. Explicitly opt into one retry
only when duplicate delivery is acceptable:

```bash
agent-kakaotalk message send <chat-id> "Hello" --retry-unknown-delivery
agent-kakaotalk message upload <chat-id> ./report.pdf --retry-unknown-delivery
```

The opt-in can duplicate messages or uploads; it does not retry every provider
rejection or generic error. See Pattern 11 in `references/common-patterns.md`.
SDK protocol-field defaults/overrides and evidence limits are documented in
[the SDK guide](https://agent-messenger.dev/docs/sdk/kakaotalk#protocol-fields-meaning-defaults-and-evidence-limits).

```bash
# List messages in a chat room
agent-kakaotalk message list <chat-id>
agent-kakaotalk message list <chat-id> -n 50
agent-kakaotalk message list <chat-id> --from <log-id>
agent-kakaotalk message list <chat-id> --pretty

# Read history losslessly, oldest first, one page at a time
agent-kakaotalk message page <chat-id> --from <log-id>
agent-kakaotalk message page <chat-id> --from <log-id> -n 50
agent-kakaotalk message page <chat-id> --pretty

# Send a text message
agent-kakaotalk message send <chat-id> "Hello world"
agent-kakaotalk message send <chat-id> "Hello world" --pretty

# Send a quoted reply to a specific message (use a log_id from `message list`)
agent-kakaotalk message send <chat-id> "Replying to this" --reply-to <log-id>

# Mention (tag) a member; the text must contain @<name>
agent-kakaotalk message send <chat-id> "@Alice hello" --mention <user-id>
agent-kakaotalk message send <chat-id> "@Alice hello" --mention <user-id>:Alice

# Send a quoted reply when you already have the target message (no history lookup)
agent-kakaotalk message send <chat-id> "Replying to this" \
  --reply-to-json '{"log_id":"<log-id>","author_id":<author-id>,"message":"<target text>","type":1}'

# Send a file (auto-routes by MIME: photo / video / audio / generic file)
agent-kakaotalk message upload <chat-id> ./photo.jpg
agent-kakaotalk message upload <chat-id> ./clip.mp4
agent-kakaotalk message upload <chat-id> ./voice.m4a
agent-kakaotalk message upload <chat-id> ./report.pdf

# Send a multi-photo gallery (2+ images in one message)
agent-kakaotalk message upload <chat-id> ./img1.jpg ./img2.jpg ./img3.jpg

# Force a specific kind (override auto-routing)
agent-kakaotalk message upload <chat-id> ./clip.mp4 --as file       # send as generic file, not video
agent-kakaotalk message upload <chat-id> ./image --as photo         # extension-less file
agent-kakaotalk message upload <chat-id> ./data.bin --mime application/octet-stream

# Mark messages as read up to a given log ID
agent-kakaotalk message mark-read <chat-id> <log-id>
agent-kakaotalk message mark-read <chat-id> <log-id> --pretty
agent-kakaotalk message mark-read <chat-id> <log-id> --link-id <li>   # open chats only

# Show the typing indicator ("..." dots) in a chat room for ~5s
agent-kakaotalk message typing <chat-id>
agent-kakaotalk message typing <chat-id> --pretty
agent-kakaotalk message typing <chat-id> --link-id <li>   # optional open-chat link id override

# Use a specific account
agent-kakaotalk message list <chat-id> --account <account-id>
agent-kakaotalk message page <chat-id> --from <log-id> --account <account-id>
agent-kakaotalk message send <chat-id> "Hello" --account <account-id>
agent-kakaotalk message upload <chat-id> ./photo.jpg --account <account-id>
agent-kakaotalk message mark-read <chat-id> <log-id> --account <account-id>
agent-kakaotalk message typing <chat-id> --account <account-id>
```

`message send` prints the send result (`success`, `status_code`, `chat_id`, `log_id`, `sent_at`). Like `upload`, `mark-read`, and `typing`, the process exits non-zero when `success` is `false`, so shell scripts can branch on the exit code as well as on the JSON.

#### Replying to a Message

`--reply-to <log-id>` sends the text as a quoted reply that references an existing message. Get the `log_id` from `message list` output. The CLI looks up the target in the chat's recent history (latest 100 messages) to build the quote, so the target must be reasonably recent. If it is not there, the command fails with `code: "reply_target_not_found"` without sending.

```bash
# Find the message you want to reply to
agent-kakaotalk message list <chat-id> -n 50

# Reply to it by its log_id
agent-kakaotalk message send <chat-id> "Good point!" --reply-to 1234567890
```

If the `log_id` is not found in the latest 100 messages, the command errors out without sending.

`--reply-to-json <json>` skips that lookup when you already hold the target message, for example a `message` event from the listener or a row from an earlier `message list`. Pass a JSON object with `log_id`, `author_id`, `message`, and `type` (the listener event calls it `message_type`). Extra fields such as `author_name` are ignored, so a `message list` row works as is. Because nothing is looked up, the target can be older than the latest 100 messages, and the send needs no `MCHATLOGS`/`SYNCMSG` round trips. The CLI does not check that the target exists or that the fields match it: the quote shows whatever you pass.

```bash
# Reply to a message you already have, even an old one
agent-kakaotalk message send <chat-id> "Good point!" \
  --reply-to-json '{"log_id":"3947068532267313155","author_id":7,"message":"original text","type":1}'

# Pipe a row straight from message list
TARGET=$(agent-kakaotalk message list <chat-id> -n 1 | jq -c '.[0]')
agent-kakaotalk message send <chat-id> "Replying to the latest message" --reply-to-json "$TARGET"
```

- Ids may be decimal strings or bare JSON integers. Integers larger than `Number.MAX_SAFE_INTEGER` (real `log_id`s, open-chat `author_id`s) are parsed exactly, never rounded.
- The optional `link_id` is the open chat's link id. Leave it out and the CLI resolves it the same way as for `--reply-to`; pass it only for open chats, because the CLI writes it as given.
- `--reply-to` and `--reply-to-json` cannot be combined. A malformed object (bad JSON, a missing or non-integer id, a `message` that is neither a string nor null, a non-integer `type`) errors out without sending.

In open chats (오픈채팅) the reply also carries the room's link id as `src_linkId`. The CLI resolves it on its own: from the login snapshot when the room is there, otherwise through a read-only `CHATINFO` lookup that does not change read state. You never pass `--link-id` for a reply. The open-chat reply bubble itself has not been checked against a live server yet.

A send counts as delivered only when the server returns a non-zero `log_id`. A `WRITE` acknowledgment with `status_code: 0` but `log_id: "0"` is reported as `"success": false` and the process exits non-zero, because no message was created.

#### Mentioning Users

`--mention <user-id>` tags a member so KakaoTalk renders the `@name` as a mention and notifies them. The text must already contain `@<name>` for every mentioned user. Repeat the flag to tag several users. The CLI also accepts `--mention` together with `--reply-to`, but mentions inside a quoted reply have not yet been verified against a live server.

```bash
# Name is looked up from the chat's member list (the member's nickname in this chat)
agent-kakaotalk message send <chat-id> "@Alice the build is green" --mention 1234567890

# Pass the name explicitly as <user-id>:<name> (no member lookup)
agent-kakaotalk message send <chat-id> "@Alice @Bob standup in 5" --mention 1234567890:Alice --mention 2345678901:Bob

# Mention inside a quoted reply
agent-kakaotalk message send <chat-id> "@Alice agreed" --reply-to <log-id> --mention 1234567890:Alice
```

- A bare `<user-id>` is resolved to that member's nickname in the chat. If the nickname cannot be resolved, the command errors out without sending; pass `<user-id>:<name>` instead.
- Every mentioned `@<name>` must appear in the text as a whole tag. If one is missing, the command errors out without sending and names the missing `@<name>`. A Latin name followed directly by another Latin letter or digit does not count (`@Kimberly` does not tag `Kim`).
- Two different users with the same name cannot be told apart, so the command errors out without sending.
- The same user can be tagged more than once in one message; each `@<name>` occurrence is tagged.
- Output is the same send result as a plain `message send`.

#### Sending Attachments

`message upload` sends photos, videos, audio, and arbitrary files to a chat. The CLI sniffs the MIME type from the filename and dispatches to the matching KakaoTalk message type, so the common case is a single command and a file path:

```bash
agent-kakaotalk message upload <chat-id> ./report.pdf
```

Routing rules:

| Filename / MIME | Sent as | KakaoTalk renders it as |
| --- | --- | --- |
| `image/*` (`.jpg`, `.png`, `.gif`, `.webp`) | photo | Inline image with tap-to-zoom |
| `video/*` (`.mp4`, `.mov`, `.webm`) | video | Inline player with play button |
| `audio/*` (`.m4a`, `.mp3`, `.wav`, `.ogg`) | audio | Voice-message bubble with waveform |
| anything else | file | Generic file attachment with download icon |

Multi-photo galleries (one message that contains several images): pass 2+ files and the CLI uses the gallery flow automatically.

```bash
agent-kakaotalk message upload <chat-id> ./img1.jpg ./img2.jpg ./img3.jpg
```

Override the auto-routing with `--as <photo|video|audio|file|multi>` when you need explicit control — for example, to send an `.mp4` as a generic downloadable file instead of an inline video. Use `--mime <type>` to override MIME detection (handy for extension-less files or when the caller knows better than the filename).

Output (JSON by default; `--pretty` pretty-prints the same JSON):

```json
{ "success": true, "status_code": 0, "chat_id": "9876543210", "log_id": "3846830417126748160", "sent_at": 1779509936 }
```

The process exits non-zero when `success` is `false`.

Notes:
- All attachment kinds use the same SHIP / POST / COMPLETE LOCO pipeline (and MSHIP / MPOST / FORWARD for multi-photo). The server registers the chatlog itself once the upload finishes; no follow-up text message is needed.
- KakaoTalk caps single-message attachment sizes server-side (currently ~300MB for files, ~20MB per image in multi-photo). The CLI surfaces the server's status code on rejection.
- Filenames are preserved on the recipient side for `file` kind, used as a display label for `audio`, and ignored for `photo` / `video` (the client renders the bytes directly).
- Each upload opens one fresh TCP+LOCO connection per attachment. Multi-photo opens N connections in parallel.
- If any photo in a gallery fails to upload, nothing is posted and the command fails with `code: "send_multi_photo_failed"`. Open chats currently reject galleries with `status_code: -999`; upload the photos one at a time there.

#### Read Status

The read-status API is SDK-only: `getReadWatermarks(chatId)` seeds each member's
last-read `log_id`, and `computeReadStatus(...)` reports who has read a message.
A member counts as having read it iff `watermark >= log_id`; always exclude the
message sender (and any other caller-selected IDs) from the calculation.

`getReadWatermarks` sends `CHATONROOM`, a room-entry call that may clear your own
unread count (#315), and the server returns watermarks only on the first
`CHATONROOM` for a chat in a session. Call it once per chat per LOCO session.
The result is a snapshot the SDK never updates: store it yourself and advance
each watermark from listener `read` events (`DECUNREAD` pushes), only ever
forward. Do not poll `CHATONROOM`. On `disconnected`, drop the stored
watermarks; after the reconnect you may seed each chat once again.

#### Mark as Read

`message mark-read` sends a LOCO `NOTIREAD` packet to advance the server-side read watermark for a chat. The watermark is a `log_id` — typically the latest message's `log_id` from `message list` — not a timestamp.

Output (JSON by default; `--pretty` pretty-prints the same JSON):

```json
{ "success": true, "status_code": 0, "chat_id": "9876543210", "watermark": "123456789" }
```

The process exits non-zero when `success` is `false` so shell scripts can branch on it.

Notes:
- Caller-driven and explicit — there is no auto-mark-on-receive behavior. Blind acking incoming messages would be a distinct behavioral fingerprint against an undocumented protocol and is intentionally out of scope.
- Observed in testing on a sub-device tablet slot (the default `agent-messenger` slot). KakaoTalk does not support third-party clients; server behavior may vary by chat type, account region, or client version. Use sparingly; avoid tight loops.
- The phone's home-screen OS unread badge may lag until the phone client foregrounds; the in-app counter updates faster. Observed quirk, not a guaranteed contract.
- For open chats (오픈채팅) pass `--link-id <li>` (the `li` field on the open chat). Without it the server returns a non-zero `body.status`, which the CLI reports as `"success": false` with the server's status code, and exits non-zero.

#### Typing Indicator

`message typing` sends one LOCO `ACTION` packet (typing subtype) so the other members see the animated "..." indicator. It does not create a message and does not change read state.

Output (JSON by default; `--pretty` pretty-prints the same JSON):

```json
{ "success": true, "status_code": 0, "chat_id": "9876543210" }
```

Errors are printed as `{"error": "..."}` (plus `code` when available, see [Error Handling](#error-handling)) and the process exits non-zero:
- A non-zero LOCO status from the server is reported as `{"error": "ACTION failed: statusCode=<n>"}`.
- A non-numeric `<chat-id>` or `--link-id` is rejected before the typing `ACTION` is sent (`invalid_chat_id` / `invalid_link_id`).

Notes:
- One pulse lasts about 5 seconds on the recipient's client. To keep the indicator up while you prepare a long reply, call it again every few seconds and stop once the reply is sent.
- Each CLI invocation logs in and opens its own LOCO connection. For frequent pulses (for example re-firing every 3s), prefer the SDK (`client.sendTyping()` on one long-lived client) over calling the CLI repeatedly.
- Open chats need the room's link id, and the CLI resolves it for you: from the login snapshot when the room is there, otherwise through a read-only `CHATINFO` lookup. Pass `--link-id <li>` only to override it. (`mark-read` still requires `--link-id` for open chats.)
- Like every LOCO write, this is an unofficial protocol call from a sub-device slot. Send it only when you are actually about to reply; avoid tight loops.

#### Message List Output

Each message includes:
- `log_id` — unique message identifier
- `type` — message type (1 = text, 2 = photo, 3 = video, 5 = audio, 12 = sticker, 18 = file, 20 = animated sticker, 27 = multi-photo, etc.)
- `author_id` — sender's user ID
- `author_name` — sender's nickname when known from the chat list (otherwise `null`; only the room's "display members" are cached)
- `message` — message text content (empty string for non-text messages like stickers)
- `attachment` — parsed JSON metadata for non-text messages (e.g. photo URL/dimensions, sticker path), or `null` for plain text. Shape varies by `type`; treat as an opaque object and narrow per message type.
- `sent_at` — Unix timestamp (milliseconds)
- `mentions` — present only when the message tags users: `[{ "user_id": "1234567890", "at": [1], "len": 5 }]`. `user_id` is the tagged user as an exact decimal string, `at` lists which `@` characters in `message` (1-based, counting every `@`) start that user's tag, and `len` is the tagged name's length without the `@`. (Observed live only for a single leading mention, `at: [1]`; the ordinal rule for multiple `@` characters is not yet verified.)
- `scope` — *(optional)* raw chat-log scope number, included only when the server sends it. Observed values: `1` for ordinary messages, `3` for open-chat thread replies. This mapping is observed behavior, not a documented contract.
- `thread_id` — *(optional)* raw chat-log thread id as an exact decimal string, omitted when absent or zero. For open-chat thread replies it has been observed to equal the parent message's `log_id`.
- `prev_id` — *(optional)* raw chat-log previous log id as an exact decimal string, omitted when absent or zero.

#### Fetching More Messages

The CLI handles internal pagination automatically. Just increase `-n` to get more messages. Pagination is capped at ~4,000 raw messages (50 pages × 80 per page). If the cap is hit, a warning is printed to stderr and results may be incomplete.

```bash
# Get latest 20 messages (default)
agent-kakaotalk message list 9876543210

# Get 50 messages
agent-kakaotalk message list 9876543210 -n 50

# Get 200 messages
agent-kakaotalk message list 9876543210 -n 200

# Get messages newer than a known log ID (forward only)
agent-kakaotalk message list 9876543210 --from 123456789
```

`message list --from` returns the **latest** N messages after the cursor. If more than N messages arrived since that point, the older ones in between are not in the output. When you need every message after a known point (catching up, collecting a range for a summary), use `message page` instead.

#### Paging History Without Gaps

`message page` returns one page of messages strictly after `--from <log-id>`, sorted oldest first. It never drops the middle of a range: if more than `-n` messages are available, it returns the **oldest** `-n` and sets `complete` to `false`, so you continue from `next_cursor`.

| Flag | Default | Description |
| ---- | ------- | ----------- |
| `--from <log-id>` | start of available history | Exclusive cursor. Only messages with a larger `log_id` are returned. |
| `-n, --count <number>` | `100` | Page size, an integer from 1 to 100. Other values are rejected before login. |
| `--account <id>` | current account | Use a specific KakaoTalk account. |
| `--pretty` | off | Pretty print JSON output. |

Output:

```json
{
  "messages": [
    {
      "log_id": "123456790",
      "type": 1,
      "author_id": 1234567890,
      "author_name": "Alice",
      "message": "Hello",
      "attachment": null,
      "sent_at": 1700000000000
    }
  ],
  "next_cursor": "123456790",
  "complete": false
}
```

- `messages` — same fields as `message list` (see Message List Output), oldest first.
- `next_cursor` — `log_id` of the last message in this page. Pass it as the next `--from`. `null` when the page is empty.
- `complete` — `true` when nothing newer than this page was available at read time. When `false`, call again with `--from <next_cursor>`.

```bash
CURSOR=123456789
while :; do
  PAGE=$(agent-kakaotalk message page 9876543210 --from "$CURSOR") || exit 1
  echo "$PAGE" | jq -c '.messages[]'
  [ "$(echo "$PAGE" | jq -r '.complete')" = "true" ] && break
  NEXT=$(echo "$PAGE" | jq -r '.next_cursor // empty')
  [ -z "$NEXT" ] && { echo "message page: complete=false but no next_cursor; history may be incomplete" >&2; exit 1; }
  CURSOR=$NEXT
done
```

Notes:
- Each CLI call logs in once. For long catch-ups prefer larger pages (`-n 100`, the default) or the SDK's `client.getMessagePage()` on one long-lived client.
- Reads use `MCHATLOGS`, falling back to `CHATINFO` + `SYNCMSG`. Neither enters the room (`CHATONROOM`), so paging does not change read state.
- Errors are printed as `{"error": "..."}` and the process exits non-zero (for example an invalid `--count`, a non-numeric `<chat-id>`, an empty or non-numeric `--from`, or a non-zero LOCO status).

## Output Format

### JSON (Default)

All commands output JSON by default for AI consumption:

```json
{
  "chat_id": "9876543210",
  "type": 2,
  "display_name": "Alice, Bob",
  "title": null,
  "active_members": 3,
  "unread_count": 5,
  "last_message": {
    "author_id": 1111111111,
    "author_name": "Alice",
    "message": "Hello everyone!",
    "sent_at": 1705312200000
  }
}
```

### Pretty (Human-Readable)

Use `--pretty` flag for formatted output:

```bash
agent-kakaotalk chat list --pretty
```

## Global Options

| Option      | Description                                                  |
| ----------- | ------------------------------------------------------------ |
| `--account` | Use a specific KakaoTalk account (default: current account)  |
| `--pretty`  | Human-readable output instead of JSON                        |

## Common Patterns

See `references/common-patterns.md` for typical AI agent workflows.

## Templates

See `templates/` directory for runnable examples:

- `post-message.sh` - Send messages with error handling
- `monitor-chat.sh` - Monitor a chat for new messages
- `chat-summary.sh` - Generate chat summary

## Error Handling

Errors raised while a command runs go through the shared error handler: they are printed to stderr as JSON and the process exits non-zero:

```json
{
  "error": "LOCO packet timeout: GETMEM (15000ms)"
}
```

Some failures do not go through that handler, so check the exit code first and read both streams:

- Missing or unknown account (`--account` not found, no stored account) prints `{"error": "..."}` to **stdout** and exits 1.
- Missing credentials are checked before any non-`auth` command runs. That failure is printed to stderr as plain text (not JSON) and exits 1.
- `auth` subcommands report their failures (and non-interactive `auth login` next-action steps) as result JSON on stdout; check that JSON rather than expecting the shared stderr format.
- `member kick` without `--force`, and `success: false` results from `message upload`, `message mark-read`, `message typing`, `member kick`, `member kick-list`, and `member unkick` print their result JSON to stdout and exit 1.
- `message send` prints its result JSON to stdout but currently exits 0 even when the result reports `success: false`. Check the `success` field of its output.

When the underlying error carries a machine-readable code, it is included as `code`. Branch on `code` rather than matching the English `error` text, which may change. Errors without a code (like the one above) omit the field. When the server rejected the request with a numeric status, it is included as `serverStatus` (for example `-950` for an expired token).

```json
{
  "error": "Reply target log-id 1234567890 not found in the latest 100 messages of chat 9876543210",
  "code": "reply_target_not_found"
}
```

Codes you are likely to see:

- `delivery_unknown` — a send was written but not confirmed. The message may have been delivered; check `message list` before resending.
- `invalid_access_token` — the stored token was rejected (server status -950). Run the `auth refresh --account <id>` command from the message once (it names the account that failed), then retry the command. If refresh fails, or the message says the credential was extracted from the desktop app, run `auth login`.
- `refresh_token_missing` / `refresh_credentials_missing` / `refresh_unsupported_auth_method` / `refresh_rejected` — `auth refresh` cannot renew this credential (`refresh_rejected` includes `server_status`). Run `auth login`.
- `refresh_account_changed` — the account was logged out or logged in again during the refresh; nothing was saved. Retry the original command; it uses whatever credential is stored now.
- `refresh_persist_failed` — Kakao issued new tokens but saving them failed; the credential file is unchanged. Run `auth login` if the next refresh fails.
- `refresh_persist_incomplete` — the new tokens were saved, but a step after the save failed. The saved credential can be used; check it with `auth status`.
- `credentials_unreadable` — the credentials file could not be read or parsed. Ask the user before removing it; then run `auth login`.
- `refresh_http_error` / `refresh_timeout` / `refresh_request_failed` / `refresh_malformed_response` — the refresh request failed. Don't loop on `auth refresh`; ask the user before retrying or re-authenticating.
- `login_rejected` — the server rejected the login with another status (see the message).
- `invalid_mention` — a `--mention` target's `@<name>` is not in the text. Nothing was sent.
- `reply_target_not_found` — the `--reply-to` log-id is not in the latest 100 messages. Nothing was sent; use `--reply-to-json` for older messages.
- `invalid_channel` — the `chat open --channel` value is not a `_xxxx` id or a numeric user ID. No request was made.
- `channel_not_found` — `chat open --channel` found no KakaoTalk Channel with that id. Nothing was added; check the id.
- `channel_lookup_failed` — the channel profile lookup failed with another HTTP status (see the message, e.g. 429 or 503). Nothing was added; retry later.
- `add_channel_failed` — adding the channel failed. When the server rejected it with a status, `serverStatus` is set (-950 means the stored token expired); an HTTP failure has the status only in the message.
- `channel_chat_missing` — the channel was added but the server returned no 1:1 chat room.
- `invalid_chat_id` / `invalid_link_id` / `invalid_log_id` — a numeric argument was malformed. Nothing was sent.

Common errors:

- `No KakaoTalk credentials found` — not authenticated. Run `auth login`.
- `bad_credentials` — wrong email or password. Cached credentials from the desktop app may be stale. Ask the user to provide credentials manually with `--email` and `--password`.
- `login_failed` — device slot conflict or unknown login error. Run with `--debug` for the full server response.
- `passcode_request_failed` — failed to request device verification code.
- `registration_timeout` — passcode expired before user confirmed on phone.
- `login_http_error` — network issue reaching KakaoTalk servers.
- `LOCO packet timeout` — messaging protocol timed out (server may be overloaded). A send that was already written times out as `delivery_unknown` instead.
- `Message text does not contain "@<name>" for user ...` / `Could not resolve a nickname for --mention ...` — a `--mention` target's `@<name>` is not in the text, or its nickname could not be looked up. Nothing was sent. Fix the text or pass `--mention <user-id>:<name>`.
- `member_snapshot_changed_or_incomplete` — `member list` could not confirm a complete, stable member list (membership changed during the read, or the server returned fewer member records than the active count). Retry once; if it keeps failing, use `--allow-partial` for a best-effort list, or `--allow-room-entry` if the user accepts that the chat may be marked as read.

## Configuration

Credentials stored in `~/.config/agent-messenger/kakaotalk-credentials.json` (0600 permissions). See [references/authentication.md](references/authentication.md) for format and security details.

Config format:

```json
{
  "current_account": "1234567890",
  "accounts": {
    "1234567890": {
      "account_id": "1234567890",
      "oauth_token": "...",
      "user_id": "1234567890",
      "refresh_token": "...",
      "device_uuid": "...",
      "device_type": "tablet",
      "created_at": "2025-01-15T10:30:00.000Z",
      "updated_at": "2025-01-15T10:30:00.000Z"
    }
  }
}
```

## SDK: Programmatic Usage

`KakaoTalkClient` is available as a TypeScript SDK for building scripts and automations.

### Setup

```typescript
import { KakaoTalkClient } from 'agent-messenger/kakaotalk'

const client = await new KakaoTalkClient().login()
```

Or with manual credential management:

```typescript
import { KakaoTalkClient, KakaoCredentialManager } from 'agent-messenger/kakaotalk'

const manager = new KakaoCredentialManager()
const account = await manager.getAccount()
if (!account) throw new Error('Not authenticated')

const client = await new KakaoTalkClient().login({ oauthToken: account.oauth_token, userId: account.user_id, deviceUuid: account.device_uuid })
```

For caller-managed token renewal, use the explicit SDK primitive:

```typescript
import { refreshKakaoOAuthToken } from 'agent-messenger/kakaotalk'

if (!account.refresh_token) throw new Error('No KakaoTalk refresh token')

const refreshed = await refreshKakaoOAuthToken({
  accessToken: account.oauth_token,
  refreshToken: account.refresh_token,
  deviceUuid: account.device_uuid,
})

const nextAccount = {
  ...account,
  oauth_token: refreshed.accessToken,
  refresh_token: refreshed.refreshToken,
  updated_at: new Date().toISOString(),
}

// Persist nextAccount atomically before another client uses this credential.
// The refresh primitive intentionally does not write credential files or retry login.
```

Kakao can rotate the refresh token. Never refresh a copied production credential and discard the returned token set. See [references/authentication.md](references/authentication.md) for error codes and the controlled canary procedure.

### Example

```typescript
try {
  // Get your profile
  const profile = await client.getProfile()

  // List chats
  const chats = await client.getChats()

  // Send a message
  if (chats.length === 0) throw new Error('No chats found')
  const chatId = chats[0].chat_id
  const result = await client.sendMessage(chatId, 'Hello from SDK!')

  // Send a file (photo / video / audio / file auto-routed by MIME). Pass
  // an array to send several at once — all-image arrays become a gallery.
  const photo = await Bun.file('./photo.jpg').bytes()
  await client.sendAttachment(chatId, photo, 'photo.jpg')

  // Read messages
  const messages = await client.getMessages(chatId, { count: 50 })

  // Reply to a message by quoting it
  const target = messages[messages.length - 1]
  await client.sendMessage(chatId, 'Replying to your last message', {
    replyTo: { log_id: target.log_id, author_id: target.author_id, message: target.message, type: target.type },
  })
  // Optional: pass link_id (open chats) to skip the link id lookup
} finally {
  // Always close when done (LOCO TCP connection)
  client.close()
}
```

### Full API Reference

See the [KakaoTalk SDK documentation](https://agent-messenger.dev/docs/sdk/kakaotalk) for complete method signatures, types, schemas, and examples.

## Limitations

- Auto-extraction of email/password from the desktop app is **macOS and Windows only** (KakaoTalk desktop is not available on Linux). Linux users must pass `--email` and `--password` (or `--password-file`) explicitly — the LOCO protocol, login flow, and all messaging features work on Linux.
- No chat room creation
- No friend list management
- No reactions or emoji
- No message editing or deletion
- No open chat (오픈채팅) browsing or joining. Moderation is limited to kicking members and managing the kick list (`member kick`, `member kick-list`, `member unkick`)
- No search across chats
- Stickers / emoticons cannot be sent (inbound stickers expose pack/path metadata, but the sticker store requires desktop-app purchase flows the SDK does not replicate). Photos, videos, audio, and arbitrary files can both be received and sent — see [`message upload`](#message-commands) and [`KakaoTalkClient.sendAttachment`](#sdk-programmatic-usage).
- Chat IDs are numeric and not human-readable — use `chat list` to discover them

## Troubleshooting

### `agent-kakaotalk: command not found`

**`agent-kakaotalk` is NOT the npm package name.** The npm package is `agent-messenger`.

If the package is installed globally, use `agent-kakaotalk` directly:

```bash
agent-kakaotalk chat list --pretty
```

If the package is NOT installed, use `--package` to install and run:

```bash
npx -y --package agent-messenger agent-kakaotalk chat list --pretty
bunx --package agent-messenger agent-kakaotalk chat list --pretty
pnpm dlx --package agent-messenger agent-kakaotalk chat list --pretty
```

> **Note**: If the user prefers a different package runner, use the matching command above.

**NEVER run `npx agent-kakaotalk`, `bunx agent-kakaotalk`, or `pnpm dlx agent-kakaotalk`** without `--package agent-messenger`. It will fail or install a wrong package since `agent-kakaotalk` is not the npm package name.

### Password prompt on fresh install

On fresh installs, the desktop app (macOS or Windows) may hash or omit the password from its cache, so the CLI cannot extract it automatically. The CLI will prompt for the password once to register the device — via a native dialog on macOS (AppKit), Windows (PowerShell WinForms), or Linux (`zenity` / `kdialog`), or via a TTY prompt if a terminal is available. After registration, the password is never needed again.

On Linux there is no desktop app to extract from, so always provide credentials explicitly:

```bash
agent-kakaotalk auth login --email user@example.com --password-file /tmp/.kakao-pw
```

`--password-file` reads the file then immediately deletes it, so the password never appears in shell history or process listings.

When the CLI returns `{"next_action": "run_interactive", ...}`, use a tmux session to let the user type their password securely. See "Handling `run_interactive`" above for the exact steps.

**NEVER** ask for the password in chat or pass it via `--password` — this exposes the plaintext password in conversation logs, shell history, and process lists.

### Bad credentials

If login returns `bad_credentials`, the provided password is incorrect. **Do NOT retry with `--force` or switch device slots** — the issue is the credentials themselves, not the device slot.

If the issue persists, run with `--debug` to see the full server response.

### Device slot occupied

If login fails because the tablet slot is occupied (error: `login_failed`, not `bad_credentials`):

```bash
# Option 1: Use the PC slot instead
agent-kakaotalk auth login --device-type pc --force

# Option 2: Force the tablet slot (kicks existing tablet session)
agent-kakaotalk auth login --device-type tablet --force
```

### Passcode verification timeout

If the passcode expires before you confirm on your phone:

1. Run `agent-kakaotalk auth login` again — a new passcode will be generated
2. Confirm the code on your phone within the time limit
3. The CLI automatically completes login after confirmation

## References

- [Authentication Guide](references/authentication.md)
- [Common Patterns](references/common-patterns.md)
