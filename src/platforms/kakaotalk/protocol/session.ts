import { Binary, Long } from 'bson'

import { runPreSendHook } from '@/shared/pre-send-hook'
import { exactInteger, stringifyWithExactIntegers } from '@/shared/utils/exact-json'

import {
  KAKAO_MESSAGE_TYPE,
  type KakaoDeviceType,
  type KakaoDirectPhoto,
  type KakaoLoginOptions,
  type KakaoMention,
  type KakaoReplyExtra,
  type KakaoWriteOptions,
} from '../types'
import {
  BOOKING_HOST,
  BOOKING_PORT,
  CHECKIN_HOST,
  CHECKIN_PORT,
  COUNTRY_ISO,
  DTYPE,
  LANG,
  MCCMNC,
  MESSAGING_TLS_PORT,
  MESSAGING_TLS_OPTIONS,
  PING_INTERVAL_MS,
  PROTOCOL_VERSION,
  getLocoDeviceConfig,
} from './config'
import { LocoConnection, LocoNotConnectedError } from './connection'
import { validateLoginListResponse } from './login-response'
import { createMessageIdGenerator } from './message-id'
import type { BookingResponse, CheckinResponse, LoginListResponse, LocoPacket, SyncState } from './types'

// Mention user ids are 64-bit too (open-chat profile ids exceed 2^53), so they
// get the same exact-integer treatment as the reply ids.
function toWireMentions(mentions: ReadonlyArray<KakaoMention>): Array<Record<string, unknown>> {
  return mentions.map((m) => ({ at: m.at, len: m.len, user_id: exactInteger(m.user_id) }))
}

// Builds the WRITE body for a plain text message. Mentions ride in the `extra`
// JSON (`{"mentions":[{"at":[1],"len":3,"user_id":123}]}`) of the same type-1
// WRITE; the shared WRITE header adds an empty `extra` when none is set.
export function buildTextWriteBody(
  chatId: Long,
  text: string,
  mentions: ReadonlyArray<KakaoMention> = [],
): Record<string, unknown> {
  const body: Record<string, unknown> = { chatId, msg: text, type: 1, noSeen: false }
  if (mentions.length > 0) {
    body.extra = stringifyWithExactIntegers({ mentions: toWireMentions(mentions) })
  }
  return body
}

// Builds the WRITE body for a quoted reply. The id fields must reach the wire
// as bare 64-bit integer tokens, exactly as official clients write them, so
// they never pass through a JS number (real log ids exceed 2^53).
export function buildReplyWriteBody(chatId: Long, text: string, extra: KakaoReplyExtra): Record<string, unknown> {
  const wireExtra = {
    ...extra,
    src_logId: exactInteger(extra.src_logId),
    src_userId: exactInteger(extra.src_userId),
    mentions: toWireMentions(extra.mentions),
    ...(extra.src_linkId !== undefined ? { src_linkId: exactInteger(extra.src_linkId) } : {}),
  }
  return {
    chatId,
    msg: text,
    type: KAKAO_MESSAGE_TYPE.REPLY,
    noSeen: false,
    extra: stringifyWithExactIntegers(wireExtra),
  }
}

// LOCO opcode string emitted on the wire for typing indicator pulses.
// Reverse-engineered from KakaoTalk 25.x — see `LocoSession.sendTyping` docs.
export const TYPING_ACTION_METHOD = 'ACTION'

// Builds the BSON body the official KakaoTalk client emits for the typing
// indicator subtype of the `ACTION` opcode. Exported so protocol tests can lock
// the exact field shape.
export function buildTypingActionBody(chatId: Long, linkId?: Long): Record<string, unknown> {
  const body: Record<string, unknown> = { chatId, type: 1 }
  // Must omit the field entirely (not `null`) for normal chats — the official
  // client only populates linkId for OpenChat rooms, and sending null here
  // would change server routing.
  if (linkId !== undefined) body.linkId = linkId
  return body
}

// The one-and-only delegation from `LocoSession.sendTyping` to a `sendPacket`
// implementation. Extracting this makes the wire boundary directly testable
// with a fake connection object — no `LocoSession` instantiation required,
// which side-steps the `mock.module('./session', …)` set up by `client.test.ts`.
// `LocoSession.sendTyping` is a 2-line delegation to this helper, so any test
// that pins this function's behaviour also pins the class method's contract.
export async function sendTypingPacket(
  connection: { sendPacket: (method: string, body: Record<string, unknown>) => Promise<LocoPacket> },
  chatId: Long,
  linkId?: Long,
  account?: string,
): Promise<LocoPacket> {
  await runPreSendHook({
    version: 1,
    platform: 'kakaotalk',
    account,
    action: 'typing',
    target: { id: chatId.toString() },
  })
  return connection.sendPacket(TYPING_ACTION_METHOD, buildTypingActionBody(chatId, linkId))
}

// Open chat moderation bodies. Wire key names follow node-kakao's open channel
// and open link sessions (see protocol/NOTICE.md): these opcodes use the short
// keys `c`/`li`/`mid`/`kid` rather than `chatId`, so they must not be
// "normalized" to match LEAVE/NOTIREAD. Exported so protocol tests can lock
// the exact field shape.
export function buildKickMemberBody(chatId: Long, linkId: Long, userId: Long): Record<string, unknown> {
  return { c: chatId, li: linkId, mid: userId }
}

export function buildKickListSyncBody(linkId: Long): Record<string, unknown> {
  return { li: linkId }
}

export function buildKickListDeleteBody(linkId: Long, chatId: Long, userId: Long): Record<string, unknown> {
  return { li: linkId, c: chatId, kid: userId }
}

// Shared headers must preserve reply, mention and attachment extras.
export function buildWriteBody(
  body: Record<string, unknown>,
  msgId: Long,
  options: KakaoWriteOptions = {},
): Record<string, unknown> {
  for (const key of ['silence', 'noSeen'] as const) {
    if (options[key] !== undefined && typeof options[key] !== 'boolean') throw new TypeError(`${key} must be boolean`)
  }
  const scope = options.scope ?? 1
  if (![1, 2, 3].includes(scope)) throw new RangeError('scope must be 1, 2, or 3')
  let threadId: Long | undefined
  if (options.threadId !== undefined) {
    const digits = exactInteger(options.threadId).digits
    if (BigInt(digits) <= 0n) throw new RangeError('threadId must be positive')
    threadId = Long.fromString(digits)
  }
  if (options.extra !== undefined) {
    if (body.extra !== undefined) throw new TypeError('extra cannot replace generated mention/reply payloads')
    const extra: unknown = JSON.parse(options.extra)
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) throw new TypeError('extra must be a JSON object')
  }
  return {
    ...body,
    msgId,
    scope,
    ...(threadId ? { threadId } : {}),
    silence: options.silence ?? false,
    noSeen: options.noSeen ?? body.noSeen ?? false,
    extra: options.extra ?? body.extra ?? '{}',
  }
}

export function buildPhotosWriteBody(chatId: Long, photos: KakaoDirectPhoto[], msgId: Long): Record<string, unknown> {
  const extra = JSON.stringify({ cmtl: photos.map(() => '') })
  return buildWriteBody({ chatId, type: KAKAO_MESSAGE_TYPE.MULTIPHOTO, photos, extra }, msgId)
}

// The common headers were verified live on the tablet role only. PC keeps the
// earlier WRITE shape unless the caller explicitly passes WRITE options.
export function buildRoleWriteBody(
  deviceType: KakaoDeviceType,
  body: Record<string, unknown>,
  nextMsgId: () => Long,
  options?: KakaoWriteOptions,
): Record<string, unknown> {
  if (deviceType !== 'tablet' && options === undefined) return body
  return buildWriteBody(body, nextMsgId(), options)
}

export function connectMessagingServer(
  connection: Pick<LocoConnection, 'connectTls' | 'connectSecure'>,
  host: string,
  port: number,
  deviceType: KakaoDeviceType,
): Promise<void> {
  return deviceType === 'tablet'
    ? connection.connectTls(host, MESSAGING_TLS_PORT, MESSAGING_TLS_OPTIONS)
    : connection.connectSecure(host, port)
}

export function buildLoginFields(
  options: KakaoLoginOptions = {},
  deviceType: KakaoDeviceType = 'tablet',
): {
  checkin: Record<string, unknown>
  login: Record<string, unknown>
} {
  // KR preserves the SDK's historical default; Android's inspected CHECKIN
  // builder omits this key. Neither choice is required by the tested server.
  const countryISO = options.countryISO === undefined ? COUNTRY_ISO : options.countryISO
  if (countryISO !== null && (typeof countryISO !== 'string' || !/^[A-Z]{2}$/.test(countryISO))) {
    throw new TypeError('countryISO must be an uppercase two-letter code or null')
  }
  // isSw=false was verified live on the tablet role only; PC omits it as before.
  const isSwitching = options.isSwitching === undefined ? (deviceType === 'tablet' ? false : null) : options.isSwitching
  if (isSwitching !== null && typeof isSwitching !== 'boolean')
    throw new TypeError('isSwitching must be boolean or null')
  const revisions = [options.blockRevision ?? 0, options.plusBlockRevision ?? 0]
  for (const revision of revisions) {
    if (!Number.isInteger(revision) || revision < 0 || revision > 0xffff) {
      throw new RangeError('Block revisions must be unsigned 16-bit integers')
    }
  }
  const rp = Buffer.alloc(6)
  rp.writeUInt16LE(revisions[0]!, 0)
  rp.writeInt16LE(-1, 2)
  rp.writeUInt16LE(revisions[1]!, 4)
  return {
    checkin: countryISO === null ? {} : { countryISO },
    login: { rp: new Binary(rp), ...(isSwitching === null ? {} : { isSw: isSwitching }) },
  }
}

export class LocoSession {
  private readonly loginFields: ReturnType<typeof buildLoginFields>
  constructor(
    private nextMessageId?: () => number,
    private readonly loginOptions: KakaoLoginOptions = {},
  ) {
    this.loginFields = buildLoginFields(loginOptions)
  }
  private connection: LocoConnection | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private pushHandler: ((packet: LocoPacket) => void) | null = null
  private closeHandler: (() => void) | null = null
  private deviceType: KakaoDeviceType = 'tablet'
  private accountId: string | undefined

  async login(
    oauthToken: string,
    userId: string,
    deviceUuid: string,
    syncState?: SyncState,
    deviceType?: KakaoDeviceType,
  ): Promise<LoginListResponse> {
    this.accountId = userId
    this.deviceType = deviceType ?? 'tablet'
    this.nextMessageId ??= createMessageIdGenerator(deviceUuid)
    const deviceConfig = getLocoDeviceConfig(this.deviceType)

    const { host, port } = await this.bookAndCheckin(userId, deviceConfig)

    this.connection = new LocoConnection()
    await connectMessagingServer(this.connection, host, port, this.deviceType)

    if (this.pushHandler) {
      this.connection.onPush(this.pushHandler)
    }
    if (this.closeHandler) {
      this.connection.onClose(this.closeHandler)
    }

    const chatIds = syncState?.chatIds.map((id) => new Long(id.low, id.high)) ?? []
    const maxIds = syncState?.maxIds.map((id) => new Long(id.low, id.high)) ?? []
    const lastTokenId = syncState ? new Long(syncState.lastTokenId.low, syncState.lastTokenId.high) : Long.fromNumber(0)
    const lbk = syncState?.lbk ?? 0

    try {
      const response = await this.connection.sendPacket('LOGINLIST', {
        appVer: deviceConfig.appVersion,
        prtVer: PROTOCOL_VERSION,
        os: deviceConfig.os,
        lang: LANG,
        dtype: DTYPE,
        duuid: deviceUuid,
        oauthToken,
        ntype: 0,
        MCCMNC: MCCMNC,
        revision: syncState?.revision ?? 0,
        chatIds,
        maxIds,
        lastTokenId,
        lbk,
        ...buildLoginFields(this.loginOptions, this.deviceType).login,
        bg: false,
      })

      const loginResult = validateLoginListResponse(response)
      this.startPing()
      return loginResult
    } catch (error) {
      this.connection.close()
      this.connection = null
      throw error
    }
  }

  private async bookAndCheckin(
    userId: string,
    deviceConfig: { os: string; appVersion: string; useSub: boolean },
  ): Promise<{ host: string; port: number }> {
    const bookingConn = new LocoConnection()
    await bookingConn.connectTls(BOOKING_HOST, BOOKING_PORT)

    const bookingResponse = await bookingConn.sendPacket('GETCONF', {
      os: deviceConfig.os,
      model: '',
    })
    bookingConn.close()

    const booking = bookingResponse.body as unknown as BookingResponse
    const bookingBody = bookingResponse.body as Record<string, unknown>
    const hosts = bookingBody.hosts as string[] | undefined
    const checkinHost = hosts?.[0] ?? CHECKIN_HOST
    const checkinPort = booking.wifi?.ports?.[0] ?? CHECKIN_PORT

    const checkinConn = new LocoConnection()
    await checkinConn.connectSecure(checkinHost, checkinPort)

    const checkinResponse = await checkinConn.sendPacket('CHECKIN', {
      userId: Number(userId),
      os: deviceConfig.os,
      ntype: 0,
      appVer: deviceConfig.appVersion,
      MCCMNC: MCCMNC,
      lang: LANG,
      useSub: deviceConfig.useSub,
      ...this.loginFields.checkin,
    })
    checkinConn.close()

    const checkin = checkinResponse.body as unknown as CheckinResponse
    if (!checkin.host || !checkin.port) {
      throw new Error(`Checkin failed: no host/port in response`)
    }

    return { host: checkin.host, port: checkin.port }
  }

  private sendWrite(body: Record<string, unknown>, options?: KakaoWriteOptions): Promise<LocoPacket> {
    if (!this.connection || !this.nextMessageId) throw new Error('Not connected')
    const nextMessageId = this.nextMessageId
    return this.connection.sendPacket(
      'WRITE',
      buildRoleWriteBody(this.deviceType, body, () => Long.fromNumber(nextMessageId()), options),
    )
  }

  async sendMessage(
    chatId: Long,
    text: string,
    mentions?: ReadonlyArray<KakaoMention>,
    options?: KakaoWriteOptions,
  ): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'send',
      target: { id: chatId.toString() },
      text,
    })
    return this.sendWrite(buildTextWriteBody(chatId, text, mentions), options)
  }

  // Quoted reply — a WRITE with message_type 26 (REPLY) whose `extra` JSON
  // carries the source-message reference. The reply semantics ride entirely on
  // `type` + `extra`; sendWrite adds the common headers.
  async sendReply(
    chatId: Long,
    text: string,
    extra: KakaoReplyExtra,
    options?: KakaoWriteOptions,
  ): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'reply',
      target: { id: chatId.toString(), threadId: extra.src_logId },
      text,
    })
    return this.sendWrite(buildReplyWriteBody(chatId, text, extra), options)
  }

  // Sends a WRITE with non-text message_type plus the JSON-stringified `extra`
  // payload that KakaoTalk clients render as the attachment (photo, file, etc).
  // See types.ts → KakaoPhotoExtra / KakaoFileExtra for the per-type shape.
  async sendAttachment(
    chatId: Long,
    type: number,
    extra: Record<string, unknown>,
    caption = '',
    options?: KakaoWriteOptions,
  ): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'send',
      target: { id: chatId.toString() },
      text: caption,
    })
    return this.sendWrite(
      {
        chatId,
        msg: caption,
        type,
        noSeen: false,
        extra: JSON.stringify(extra),
      },
      options,
    )
  }

  // SHIP — request a media-upload ticket. Reserves a slot on a media LOCO
  // server and returns the token (k), host (vh), and port (p) the client must
  // connect to next. Sent on the main session.
  async shipMedia(chatId: Long, type: number, size: number, checksum: string, extension: string): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    const body: Record<string, unknown> = {
      c: chatId,
      t: type,
      s: Long.fromNumber(size),
      cs: checksum,
    }
    if (extension.length > 0) body.e = extension
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'upload',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('SHIP', body)
  }

  // MSHIP — multi-file equivalent of SHIP. Per-file fields become parallel
  // arrays (sl/csl/el) and the response carries kl/vhl/pl arrays the caller
  // must fan out across — one MPOST connection per entry.
  async shipMultiMedia(
    chatId: Long,
    type: number,
    sizes: number[],
    checksums: string[],
    extensions: string[],
  ): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'upload',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('MSHIP', {
      c: chatId,
      t: type,
      sl: sizes.map((s) => Long.fromNumber(s)),
      csl: checksums,
      el: extensions,
    })
  }

  // FORWARD — used after MPOST: registers a multi-attachment chatlog as one
  // message. Same shape as WRITE but the server routes the attachment to
  // multi-media rendering (galleries, multi-photo posts).
  async forwardChat(chatId: Long, type: number, extra: Record<string, unknown>, caption = ''): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'forward',
      target: { id: chatId.toString() },
      text: caption,
    })
    return this.connection.sendPacket('FORWARD', {
      chatId,
      msg: caption,
      type,
      noSeen: false,
      extra: JSON.stringify(extra),
    })
  }

  // WRITEMEDIA — what current official clients send instead of FORWARD once each
  // photo is uploaded through the HTTPS file API (see direct-upload.ts).
  async sendPhotos(chatId: Long, photos: KakaoDirectPhoto[]): Promise<LocoPacket> {
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'send',
      target: { id: chatId.toString() },
      text: '',
    })
    if (!this.connection || !this.nextMessageId) throw new LocoNotConnectedError()
    return this.connection.sendPacket(
      'WRITEMEDIA',
      buildPhotosWriteBody(chatId, photos, Long.fromNumber(this.nextMessageId())),
    )
  }

  getConnection(): LocoConnection | null {
    return this.connection
  }

  async syncMessages(chatId: Long, count = 20, cursor?: Long, maxLogId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('SYNCMSG', {
      chatId,
      cur: cursor ?? Long.fromNumber(0),
      cnt: count,
      max: maxLogId ?? Long.fromNumber(0),
    })
  }

  async getChatLogs(chatIds: Long[], sinces: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('MCHATLOGS', {
      chatIds,
      sinces,
    })
  }

  async getChatInfo(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'markRead',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('CHATONROOM', { chatId })
  }

  /**
   * Fetch detailed channel info (CHATINFO). Unlike CHATONROOM, this returns
   * a `chatInfo` sub-document containing `chatMetas` (room title, notice, etc.)
   * and `displayMembers` (user_id ↔ nickname pairs). Used to resolve the
   * canonical user-set room title.
   */
  async getChannelInfo(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('CHATINFO', { chatId })
  }

  /**
   * Fetch open-link info (INFOLINK) for one or more openchat links. The
   * response body has shape `{ ols: OpenLinkStruct[] }` where each struct's
   * `ln` field carries the open-chat link name — the canonical fallback when
   * an open chat has no user-set TITLE meta.
   */
  async getOpenLinkInfo(linkIds: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('INFOLINK', { lis: linkIds })
  }

  /**
   * Fetch the full member list for a chat (GETMEM). Response body has shape
   * `{ members: NormalMemberStruct[] | OpenMemberStruct[], token: number }`.
   * Use this to resolve nicknames for users not present in the chat list's
   * "display members" cache — necessary for groups with more than ~5 members.
   */
  async getAllMembers(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('GETMEM', { chatId })
  }

  /**
   * Fetch info for a specific subset of members in a chat (MEMBER). Response
   * body has shape `{ chatId, members: NormalMemberStruct[] | OpenMemberStruct[] }`.
   * Useful when you already have user IDs (e.g. from a CHATONROOM `mi` array
   * for >100-member rooms) and only need to resolve a few of them.
   */
  async getMembersByIds(chatId: Long, memberIds: Long[]): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('MEMBER', { chatId, memberIds })
  }

  async getChatList(lastTokenId?: Long, lastChatId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('LCHATLIST', {
      chatIds: [],
      maxIds: [],
      lastTokenId: lastTokenId ?? Long.fromNumber(0),
      lastChatId: lastChatId ?? Long.fromNumber(0),
    })
  }

  /**
   * Advance the server-side read watermark for a chat (NOTIREAD). Open chats
   * supply `linkId`; normal chats must omit it (the wire `li` key must be
   * absent, not null/0).
   */
  async leaveChat(chatId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'leave',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('LEAVE', { chatId })
  }

  /**
   * Kick a member from an open chat (KICKMEM). The server answers with a
   * non-zero status when the caller is not the host or a co-host, or when the
   * room is not an open chat. A kicked member cannot rejoin through the same
   * link until removed from the kick list (`deleteKickListItem`).
   */
  async kickMember(chatId: Long, linkId: Long, userId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'kick',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('KICKMEM', buildKickMemberBody(chatId, linkId, userId))
  }

  /**
   * Fetch the kick list of an open chat link (KLSYNC). The response body
   * carries `kickMembers`, one entry per member blocked from rejoining.
   */
  async getKickList(linkId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return this.connection.sendPacket('KLSYNC', buildKickListSyncBody(linkId))
  }

  /**
   * Remove a member from an open chat link's kick list (KLDELITEM) so they
   * can rejoin. This does not add them back to the room.
   */
  async deleteKickListItem(linkId: Long, chatId: Long, userId: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'unkick',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('KLDELITEM', buildKickListDeleteBody(linkId, chatId, userId))
  }

  async markRead(chatId: Long, watermark: Long, linkId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    const body: Record<string, unknown> = { chatId, watermark }
    if (linkId !== undefined) {
      body.li = linkId
    }
    await runPreSendHook({
      version: 1,
      platform: 'kakaotalk',
      account: this.accountId,
      action: 'markRead',
      target: { id: chatId.toString() },
    })
    return this.connection.sendPacket('NOTIREAD', body)
  }

  /**
   * Fire a single typing pulse to peers of a chat — this is what triggers the
   * animated "…" dots the recipient sees while somebody is composing.
   *
   * Under the hood this sends the LOCO `ACTION` opcode with `type=1`. The
   * KakaoTalk client-side lifetime is ~5s per pulse, so callers wanting a
   * sustained indicator must re-fire faster than that.
   *
   * Reverse-engineered from KakaoTalk 25.x: the app's LOCO layer emits an
   * `ACTION` packet with a BSON body of `{chatId, type, linkId?}` when the
   * user types in a chat. `type=1` is the value the app uses for the typing
   * indicator; other `type` values may exist for other in-composition states
   * (recording audio, attaching media, etc.) but haven't been verified. The
   * `linkId` field is omitted entirely (not sent as null) for normal chats;
   * it is only populated for OpenChat rooms.
   */
  async sendTyping(chatId: Long, linkId?: Long): Promise<LocoPacket> {
    if (!this.connection) throw new Error('Not connected')
    return sendTypingPacket(this.connection, chatId, linkId, this.accountId)
  }

  onPush(handler: (packet: LocoPacket) => void): void {
    this.pushHandler = handler
    if (this.connection) {
      this.connection.onPush(handler)
    }
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler
    if (this.connection) {
      this.connection.onClose(handler)
    }
  }

  private startPing(): void {
    this.pingTimer = setInterval(() => {
      this.connection?.sendPacket('PING', {}).catch(() => {})
    }, PING_INTERVAL_MS)
  }

  close(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    this.connection?.close()
    this.connection = null
  }
}
