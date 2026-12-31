import { Long } from 'bson'

import { PreSendDeniedError, runPreSendHook } from '@/shared/pre-send-hook'
import { parallelMap } from '@/shared/utils/concurrency'
import { exactInteger, parseJsonPreservingIntegers } from '@/shared/utils/exact-json'
import { warn } from '@/shared/utils/stderr'

import { type AttachmentInput, type ResolvedAttachment, planAttachments } from './attachment-router'
import { isOpenKakaoChatType } from './chat-classifier'
import { extractThreadFields } from './chat-log-fields'
import { detectImageDimensions } from './image-meta'
import { sha1Hex } from './media-upload'
import { buildMentions, extractMentions } from './mention'
import { LANG, PC_OS_NAME, getLocoDeviceConfig } from './protocol/config'
import { LocoNotConnectedError, LocoPacketTimeoutError } from './protocol/connection'
import { uploadPhotoDirect } from './protocol/direct-upload'
import { isSyntheticConnectionClose } from './protocol/login-response'
import { uploadMediaToLoco, uploadMultiMediaEntry } from './protocol/media-uploader'
import { createMessageIdGenerator } from './protocol/message-id'
import { formatSendResult, readResponseStatus } from './protocol/send-response'
import { LocoSession } from './protocol/session'
import type { ChatListResponse, LocoPacket, LoginListResponse, SyncState } from './protocol/types'
import { extractReadWatermarks } from './read-status'
import { KakaoSyncStateStore } from './sync-state-store'
import {
  KAKAO_MESSAGE_TYPE,
  type KakaoChannelChat,
  type KakaoChat,
  type KakaoDeviceType,
  type KakaoKickedMember,
  type KakaoKickList,
  type KakaoKickMemberResult,
  type KakaoLeaveChatResult,
  type KakaoMarkReadResult,
  type KakaoMember,
  type KakaoMemberSnapshot,
  type KakaoMemberSnapshotIncompleteReason,
  type KakaoMemberSnapshotOptions,
  type KakaoMention,
  type KakaoAccountCredentials,
  type KakaoMentionInput,
  type KakaoMessage,
  type KakaoMessagePage,
  type KakaoDirectPhoto,
  type KakaoMultiPhotoExtra,
  type KakaoPartialMemberSnapshot,
  type KakaoProfile,
  type KakaoReadWatermarks,
  type KakaoReplyExtra,
  type KakaoReplyTarget,
  type KakaoSendResult,
  type KakaoWriteOptions,
  type KakaoTalkClientOptions,
  type KakaoTypingResult,
  type KakaoUnkickMemberResult,
} from './types'

export type KakaoSessionEvent =
  | { type: 'connected'; userId: string }
  | { type: 'disconnected' }
  | { type: 'kicked'; reason: string }

export type KakaoPushHandler = (packet: LocoPacket) => void
export type KakaoSessionEventHandler = (event: KakaoSessionEvent) => void

export type KakaoTalkResponseFailureKind = 'provider_rejection' | 'transient_or_unknown'
export type KakaoTalkResponseStatusSource = 'packet' | 'body'
export type KakaoTalkGetChatFailureReason =
  | 'provider_rejection'
  | 'synthetic_connection_close'
  | 'chat_info_absent'
  | 'transport_or_unknown'

const CHANNEL_PROFILE_URL = 'https://pf.kakao.com/rocket-web/web/v2/profiles'

export class KakaoTalkError extends Error {
  code: string
  readonly serverStatus?: number
  readonly responseFailureKind?: KakaoTalkResponseFailureKind
  readonly responseStatusSource?: KakaoTalkResponseStatusSource
  readonly getChatFailureReason?: KakaoTalkGetChatFailureReason

  constructor(
    message: string,
    code: string,
    options?: {
      cause?: unknown
      serverStatus?: number
      responseFailureKind?: KakaoTalkResponseFailureKind
      responseStatusSource?: KakaoTalkResponseStatusSource
      getChatFailureReason?: KakaoTalkGetChatFailureReason
    },
  ) {
    super(message, options)
    this.name = 'KakaoTalkError'
    this.code = code
    this.serverStatus = options?.serverStatus
    this.responseFailureKind = options?.responseFailureKind
    this.responseStatusSource = options?.responseStatusSource
    this.getChatFailureReason = options?.getChatFailureReason
  }
}

// The album definitely was not sent, so a lost session must not turn this into an
// unknown delivery that can be retried.
class AlbumNotSentError extends KakaoTalkError {}

class LocoResponseError extends Error {
  readonly serverStatus?: number
  readonly responseFailureKind: KakaoTalkResponseFailureKind
  readonly responseStatusSource?: KakaoTalkResponseStatusSource

  constructor(
    message: string,
    responseFailureKind: KakaoTalkResponseFailureKind,
    options?: { serverStatus?: number; responseStatusSource?: KakaoTalkResponseStatusSource },
  ) {
    super(message)
    this.name = 'LocoResponseError'
    this.serverStatus = options?.serverStatus
    this.responseFailureKind = responseFailureKind
    this.responseStatusSource = options?.responseStatusSource
  }
}

type ChatData = Record<string, unknown>

interface SessionState {
  session: LocoSession
  loginResult: LoginListResponse
}

class MemberNameCache {
  private byChatId = new Map<string, Map<number, string>>()

  ingest(chatDatas: readonly ChatData[]): void {
    for (const chat of chatDatas) {
      const ids = chat.i as Array<{ low: number; high: number } | number> | undefined
      const names = chat.k as string[] | undefined
      if (!Array.isArray(ids) || !Array.isArray(names)) continue

      const chatId = longToString(chat.c)
      let map = this.byChatId.get(chatId)
      if (!map) {
        map = new Map()
        this.byChatId.set(chatId, map)
      }

      const len = Math.min(ids.length, names.length)
      for (let i = 0; i < len; i++) {
        const numericId = toNumericUserId(ids[i])
        if (numericId === null) continue
        const name = names[i]
        if (typeof name === 'string' && name.length > 0) {
          map.set(numericId, name)
        }
      }
    }
  }

  lookup(chatId: string, userId: number): string | null {
    return this.byChatId.get(chatId)?.get(userId) ?? null
  }

  forget(chatId: string): void {
    this.byChatId.delete(chatId)
  }

  clear(): void {
    this.byChatId.clear()
  }
}

function toNumericUserId(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    // chatDatas[].i entries are member user IDs. KakaoTalk user IDs fit in
    // 53 bits — safe to flatten the BSON Long pair to a JS number for keying.
    return (high >>> 0) * 0x100000000 + (low >>> 0)
  }
  return null
}

function bsonToLong(v: unknown): Long | undefined {
  if (v && typeof v === 'object' && 'high' in v && 'low' in v) {
    const { high, low } = v as { high: number; low: number }
    return new Long(low, high)
  }
  return undefined
}

// LCHATLIST cursor fields (lastTokenId/lastChatId) arrive as plain numbers when the
// value fits in a safe integer, because bson promotes them, and as { low, high }
// otherwise. bsonToLong only accepts the object form, so a numeric cursor became
// undefined and getChatList() re-requested the first page until MAX_PAGES.
// Kept separate from bsonToLong on purpose: its other callers (log ids, open link
// ids) rely on a numeric 0 staying absent rather than becoming a Long.
function cursorToLong(v: unknown): Long | undefined {
  if (typeof v === 'number' && Number.isSafeInteger(v)) return Long.fromNumber(v)
  if (typeof v === 'bigint') return Long.fromBigInt(v)
  return bsonToLong(v)
}

function longToString(v: unknown): string {
  if (v && typeof v === 'object' && 'high' in v && 'low' in v) {
    const { high, low } = v as { high: number; low: number }
    return ((BigInt(high >>> 0) << 32n) | BigInt(low >>> 0)).toString()
  }
  return String(v ?? 0)
}

function parseAttachmentJson(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== 'string' || raw.length === 0) return null
  try {
    const parsed = parseJsonPreservingIntegers(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const attachment = parsed as Record<string, unknown>
    return Object.keys(attachment).length > 0 ? attachment : null
  } catch {
    return null
  }
}

function parseLong(s: string): Long {
  const big = BigInt(s)
  const low = Number(big & 0xffffffffn)
  const high = Number((big >> 32n) & 0xffffffffn)
  return new Long(low, high)
}

function parseChatId(chatId: string): Long {
  try {
    return parseLong(chatId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid chatId: ${chatId}`, 'invalid_chat_id', { cause })
  }
}

function parseUserId(userId: string): Long {
  try {
    return parseLong(userId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid userId: ${userId}`, 'invalid_user_id', { cause })
  }
}

function parseLogId(logId: string): Long {
  try {
    return parseLong(logId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid logId: ${logId}`, 'invalid_log_id', { cause })
  }
}

function parseLinkId(linkId: string): Long {
  try {
    return parseLong(linkId)
  } catch (cause) {
    throw new KakaoTalkError(`Invalid linkId: ${linkId}`, 'invalid_link_id', { cause })
  }
}

// A caller-supplied reply link id skips every lookup and goes straight into
// src_linkId, so it is checked strictly: exact decimal syntax, signed 64-bit
// range, and positive. parseLong alone would turn '' into 0 and wrap
// out-of-range values.
function parseReplyLinkId(linkId: string): Long {
  let digits: string
  try {
    digits = exactInteger(linkId).digits
  } catch (cause) {
    throw new KakaoTalkError(`Invalid linkId: ${linkId}`, 'invalid_link_id', { cause })
  }
  if (BigInt(digits) <= 0n) {
    throw new KakaoTalkError(`Invalid linkId: ${linkId}`, 'invalid_link_id')
  }
  return parseLong(digits)
}

function formatChat(chat: ChatData, title: string | null, nameCache: MemberNameCache): KakaoChat {
  const memberNames = (chat.k ?? []) as string[]
  const lastLog = chat.l as Record<string, unknown> | null
  const displayName = memberNames.join(', ') || null
  const chatId = longToString(chat.c)

  return {
    chat_id: chatId,
    type: requiredChatType(chat.t),
    display_name: displayName,
    title,
    active_members: chat.a as number,
    unread_count: chat.n as number,
    last_message: lastLog
      ? {
          author_id: lastLog.authorId as number,
          author_name: nameCache.lookup(chatId, lastLog.authorId as number),
          message: lastLog.message as string,
          sent_at: lastLog.sendAt as number,
        }
      : null,
  }
}

const META_TYPE_TITLE = 3

interface ChannelMetaEntry {
  type?: number
  content?: string
}

interface ChannelInfoData {
  chatId?: unknown
  type?: unknown
  activeMembersCount?: unknown
  newMessageCount?: unknown
  invalidNewMessageCount?: unknown
  lastLogId?: unknown
  lastSeenLogId?: unknown
  lastChatLog?: Record<string, unknown> | null
  displayMembers?: Array<Record<string, unknown>>
  chatMetas?: ChannelMetaEntry[]
  li?: unknown
}

interface ChannelInfoResponse {
  chatInfo?: ChannelInfoData
}

function extractTitle(body: Record<string, unknown>): string | null {
  const info = (body as ChannelInfoResponse).chatInfo
  const metas = info?.chatMetas
  if (!Array.isArray(metas)) return null

  const titleMeta = metas.find((m) => m?.type === META_TYPE_TITLE)
  const content = titleMeta?.content
  return typeof content === 'string' && content.length > 0 ? content : null
}

function extractChannelInfo(body: Record<string, unknown>, expectedChatId: string): ChannelInfoData {
  const info = (body as ChannelInfoResponse).chatInfo
  if (!info || typeof info !== 'object') {
    throw new Error('CHATINFO response missing chatInfo')
  }
  const responseChatId = longToString(info.chatId)
  if (responseChatId !== expectedChatId) {
    throw new Error('CHATINFO response chatId mismatch')
  }
  return info
}

function requiredNonNegativeInteger(value: unknown, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`CHATINFO response invalid ${field}`)
  }
  return value as number
}

function requiredChatType(value: unknown): KakaoChat['type'] {
  if (typeof value === 'string' && value.length > 0) {
    return value
  }
  return requiredNonNegativeInteger(value, 'type')
}

function channelInfoToChatData(body: Record<string, unknown>, expectedChatId: string): ChatData {
  const info = extractChannelInfo(body, expectedChatId)
  const type = requiredChatType(info.type)
  const activeMembers = requiredNonNegativeInteger(info.activeMembersCount, 'activeMembersCount')
  const unreadCount =
    info.invalidNewMessageCount === true ? 0 : requiredNonNegativeInteger(info.newMessageCount, 'newMessageCount')
  const displayMembers = Array.isArray(info.displayMembers) ? info.displayMembers : []
  const memberIds: unknown[] = []
  const memberNames: string[] = []

  for (const member of displayMembers) {
    if (!member || typeof member !== 'object') continue
    if (member.userId === undefined || typeof member.nickName !== 'string') continue
    memberIds.push(member.userId)
    memberNames.push(member.nickName)
  }

  return {
    c: info.chatId,
    t: type,
    a: activeMembers,
    n: unreadCount,
    l: info.lastChatLog ?? null,
    ll: info.lastLogId,
    i: memberIds,
    k: memberNames,
    li: info.li,
  }
}

function extractChannelMaxLogId(body: Record<string, unknown>, expectedChatId: string): Long {
  const info = extractChannelInfo(body, expectedChatId)
  const maxLogId = bsonToLong(info.lastLogId)
  if (!maxLogId) throw new Error('CHATINFO response missing lastLogId')
  return maxLogId
}

interface OpenLinkInfoResponse {
  ols?: Array<{ ln?: unknown }>
}

function extractOpenLinkName(body: Record<string, unknown>): string | null {
  const ols = (body as OpenLinkInfoResponse).ols
  if (!Array.isArray(ols) || ols.length === 0) return null
  const ln = ols[0]?.ln
  return typeof ln === 'string' && ln.length > 0 ? ln : null
}

function isOpenChat(chat: ChatData): boolean {
  return isOpenKakaoChatType(chat.t)
}

// Packet decoding promotes safe int64 values to plain numbers, so `li` arrives as
// a number for most rooms and as { low, high } only past 2^53. Zero means "no link".
function getOpenLinkId(chat: ChatData): Long | null {
  const li = chat.li
  if (typeof li === 'number') return Number.isSafeInteger(li) && li > 0 ? Long.fromNumber(li) : null
  const linkId = bsonToLong(li)
  return linkId && !linkId.isZero() ? linkId : null
}

// Quoted replies and moderation commands in open chats need the room's link id.
// LOGINLIST may omit the room (new device, partial snapshot), so fall back to
// read-only CHATINFO, which never touches read state, instead of assuming the
// room is a regular chat.
async function resolveOpenLinkId(
  session: LocoSession,
  loginResult: LoginListResponse,
  chatId: string,
): Promise<Long | null> {
  const chat = (loginResult.chatDatas ?? []).find((entry) => longToString(entry.c) === chatId)
  if (chat && (getOpenLinkId(chat) || !isOpenChat(chat))) return getOpenLinkId(chat)

  const parsedChatId = parseLong(chatId)
  const response = await session.getChannelInfo(parsedChatId)
  assertLocoOk(response, 'CHATINFO')
  const info = extractChannelInfo(response.body as Record<string, unknown>, longToString(parsedChatId))
  return isOpenKakaoChatType(info.type) ? getOpenLinkId({ li: info.li }) : null
}

// Kick-list operations are scoped to an open chat link. Refuse locally instead of
// sending a moderation opcode for a regular chat, which has no link id.
async function requireOpenLinkId(session: LocoSession, loginResult: LoginListResponse, chatId: string): Promise<Long> {
  const linkId = await resolveOpenLinkId(session, loginResult, chatId)
  if (!linkId) {
    throw new KakaoTalkError(`Chat ${chatId} is not an open chat`, 'not_open_chat')
  }
  return linkId
}

// Moderation opcodes (KICKMEM, KLSYNC, KLDELITEM) report rejections — caller is
// not the host or a co-host, unknown member, and so on — through a non-zero
// status. Only transport failures throw, so executeWithReconnect can retry on a
// fresh session; rejections come back as `success: false` with that status.
function moderationStatus(response: LocoPacket, command: string): number {
  if (typeof response.statusCode !== 'number' || !Number.isFinite(response.statusCode)) {
    throw new LocoResponseError(`${command} failed: response status unavailable`, 'transient_or_unknown')
  }
  if (isSyntheticConnectionClose(response)) {
    throw new LocoResponseError(`${command} failed: connection closed`, 'transient_or_unknown', {
      serverStatus: response.statusCode,
      responseStatusSource: 'packet',
    })
  }
  if (response.statusCode !== 0) return response.statusCode
  const bodyStatus = response.body.status
  return typeof bodyStatus === 'number' ? bodyStatus : 0
}

// KLSYNC entry field names are not documented; accept both the long names and
// the short wire keys used by the KLDELITEM request.
function formatKickedMember(entry: Record<string, unknown>): KakaoKickedMember | null {
  const userId = entry.userId ?? entry.kid
  if (userId === undefined || userId === null) return null
  const chatId = entry.kickedChannelId ?? entry.c
  return {
    user_id: longToString(userId),
    nickname: nullableString(entry.nickName ?? entry.nickname),
    chat_id: isNonZeroLong(chatId) ? longToString(chatId) : null,
    kicked_at: nullableNumber(entry.kickedAt),
  }
}

// Open chats carry no TITLE meta; their name lives on the open link. The login
// snapshot may omit the room or its `li`, so fall back to the CHATINFO payload
// already fetched for the title instead of issuing another request.
function getTitleOpenLinkId(chat: ChatData | undefined, info: ChannelInfoData | undefined): Long | null {
  const infoIsObject = info !== null && typeof info === 'object' && !Array.isArray(info)
  const isOpen = (chat !== undefined && isOpenChat(chat)) || (infoIsObject && isOpenKakaoChatType(info.type))
  if (!isOpen) return null
  return (chat ? getOpenLinkId(chat) : null) ?? (infoIsObject ? getOpenLinkId({ li: info.li }) : null)
}

function getLoginMaxLogId(loginResult: LoginListResponse, chatId: string): Long | null {
  const chat = (loginResult.chatDatas ?? []).find((entry) => longToString(entry.c) === chatId)
  if (!chat) return null

  const lastLog = chat.l as Record<string, unknown> | null | undefined
  return bsonToLong(chat.ll) ?? bsonToLong(lastLog?.logId) ?? null
}

function matchesSearch(chat: ChatData, term: string, title: string | null = null): boolean {
  const names = [...((chat.k ?? []) as string[]), ...(title ? [title] : [])]
  const lower = term.toLowerCase()
  return names.some((n) => n.toLowerCase().includes(lower))
}

function findMaxLogId(logs: Array<Record<string, unknown>>, field: string): Long | null {
  return logs.reduce<Long | null>((max, log) => {
    const current = bsonToLong(log[field])
    if (!current) return max
    return !max || current.greaterThan(max) ? current : max
  }, null)
}

function collectChats(chatDatas: ChatData[], into: ChatData[], seen: Set<string>): void {
  for (const chat of chatDatas) {
    const id = longToString(chat.c)
    if (!seen.has(id)) {
      seen.add(id)
      into.push(chat)
    }
  }
}

function wrapError(
  error: unknown,
  code: string,
  options?: { classifyResponseFailure?: boolean; classifyGetChatFailure?: boolean },
): KakaoTalkError {
  if (error instanceof PreSendDeniedError) throw error
  if (error instanceof KakaoTalkError) {
    const responseFailureKind =
      error.responseFailureKind ?? (options?.classifyResponseFailure ? 'transient_or_unknown' : undefined)
    const getChatFailureReason =
      error.getChatFailureReason ?? (options?.classifyGetChatFailure ? 'transport_or_unknown' : undefined)
    if (responseFailureKind === error.responseFailureKind && getChatFailureReason === error.getChatFailureReason) {
      return error
    }
    return new KakaoTalkError(error.message, error.code, {
      cause: error.cause ?? error,
      serverStatus: error.serverStatus,
      responseFailureKind,
      responseStatusSource: error.responseStatusSource,
      getChatFailureReason,
    })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new KakaoTalkError(message, code, {
    cause: error,
    serverStatus: error instanceof LocoResponseError ? error.serverStatus : undefined,
    responseStatusSource: error instanceof LocoResponseError ? error.responseStatusSource : undefined,
    responseFailureKind:
      error instanceof LocoResponseError
        ? error.responseFailureKind
        : options?.classifyResponseFailure
          ? 'transient_or_unknown'
          : undefined,
    getChatFailureReason: options?.classifyGetChatFailure
      ? error instanceof LocoResponseError && error.responseFailureKind === 'provider_rejection'
        ? 'provider_rejection'
        : error instanceof LocoResponseError && error.responseStatusSource === 'packet' && error.serverStatus === -1
          ? 'synthetic_connection_close'
          : 'transport_or_unknown'
      : undefined,
  })
}

function isLoginResponseError(
  error: unknown,
): error is Error & { code: 'invalid_access_token' | 'login_rejected'; serverStatus: number } {
  if (!(error instanceof Error)) return false
  const candidate = error as Error & { code?: unknown; serverStatus?: unknown }
  return (
    (candidate.code === 'invalid_access_token' || candidate.code === 'login_rejected') &&
    typeof candidate.serverStatus === 'number'
  )
}

const MAX_PAGES = 50
const SEARCH_TITLE_CONCURRENCY = 5

function toLongLike(v: unknown): { low: number; high: number } {
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    return { low, high }
  }
  if (typeof v === 'number') {
    const big = BigInt(v)
    return { low: Number(big & 0xffffffffn), high: Number((big >> 32n) & 0xffffffffn) }
  }
  return { low: 0, high: 0 }
}

function buildSyncState(loginResult: LoginListResponse, previousRevision: number): SyncState {
  const chatDatas = (loginResult.chatDatas ?? []) as Array<Record<string, unknown>>
  return {
    version: 2,
    revision: typeof loginResult.revision === 'number' ? loginResult.revision : previousRevision,
    chatIds: chatDatas.map((chat) => toLongLike(chat.c)),
    maxIds: chatDatas.map((chat) => toLongLike(chat.ll)),
    lastTokenId: toLongLike(loginResult.lastTokenId),
    lbk: typeof loginResult.lbk === 'number' ? loginResult.lbk : 0,
  }
}

function deleteFromSyncState(state: SyncState, chatId: string): void {
  const index = state.chatIds.findIndex((entry) => longToString(entry) === chatId)
  if (index === -1) return

  state.chatIds.splice(index, 1)
  state.maxIds.splice(index, 1)
}

function upsertSyncState(state: SyncState, chatId: unknown, maxId: unknown): void {
  const chatIdString = longToString(chatId)
  const nextChatId = toLongLike(chatId)
  const nextMaxId = toLongLike(maxId)
  const index = state.chatIds.findIndex((entry) => longToString(entry) === chatIdString)

  if (index === -1) {
    state.chatIds.push(nextChatId)
    state.maxIds.push(nextMaxId)
    return
  }

  state.chatIds[index] = nextChatId
  state.maxIds[index] = nextMaxId
}

function mergeSyncState(previous: SyncState | undefined, loginResult: LoginListResponse): SyncState {
  const next = previous
    ? {
        version: 2 as const,
        revision: previous.revision,
        chatIds: [...previous.chatIds],
        maxIds: [...previous.maxIds],
        lastTokenId: previous.lastTokenId,
        lbk: previous.lbk,
      }
    : buildSyncState(loginResult, 0)

  next.revision = typeof loginResult.revision === 'number' ? loginResult.revision : next.revision
  next.lastTokenId = toLongLike(loginResult.lastTokenId)
  next.lbk = typeof loginResult.lbk === 'number' ? loginResult.lbk : next.lbk

  const delChatIds = Array.isArray(loginResult.delChatIds) ? loginResult.delChatIds : []
  for (const chatId of delChatIds) {
    deleteFromSyncState(next, longToString(chatId))
  }

  const chatDatas = Array.isArray(loginResult.chatDatas) ? loginResult.chatDatas : []
  for (const chat of chatDatas) {
    upsertSyncState(next, chat.c, chat.ll)
  }

  return next
}

function nullableString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null
}

function nullableNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function isNonZeroLong(v: unknown): boolean {
  if (typeof v === 'number') return v !== 0
  if (v && typeof v === 'object' && 'low' in v && 'high' in v) {
    const { low, high } = v as { low: number; high: number }
    return low !== 0 || high !== 0
  }
  return v !== undefined && v !== null
}

// Media completion can fail on a separate socket while the main session stays up.
function assertSendConnectionOpen(response: LocoPacket | null | undefined): void {
  if (response && isSyntheticConnectionClose(response)) {
    throw new KakaoTalkError(
      'Connection closed during send; delivery is unknown. Check history before resending.',
      'delivery_unknown',
    )
  }
}

function unknownDeliveryError(error: unknown, sessionLost: boolean): KakaoTalkError | null {
  if (error instanceof AlbumNotSentError || error instanceof PreSendDeniedError) return null
  if (error instanceof KakaoTalkError && error.code === 'delivery_unknown') return error
  if (!sessionLost && !isUnacknowledgedSend(error)) return null
  return new KakaoTalkError(
    sessionLost
      ? 'Connection interrupted; delivery is unknown. Check history before resending.'
      : 'Send was not acknowledged; delivery is unknown. Check history before resending.',
    'delivery_unknown',
    { cause: error },
  )
}

function throwAlbumNotSent(cause: unknown): never {
  if (cause instanceof PreSendDeniedError) throw cause
  const message = cause instanceof Error ? cause.message : String(cause)
  throw new AlbumNotSentError(message, 'send_multi_photo_failed', { cause })
}

// A message-creating packet that reached the socket but timed out may have been accepted.
function isUnacknowledgedSend(error: unknown): boolean {
  const cause = error instanceof KakaoTalkError ? error.cause : error
  return (
    cause instanceof LocoPacketTimeoutError &&
    cause.written &&
    (cause.method === 'WRITE' || cause.method === 'FORWARD' || cause.method === 'WRITEMEDIA')
  )
}

// Reject synthetic LocoConnection close packets ({ statusCode: -1, body.error: 'connection closed' })
// and explicit body-level failures. Required for any SDK method whose response body has no
// caller-visible error channel (e.g. GETMEM/MEMBER return `[]` for both empty rooms and dead
// sockets). Throwing here lets executeWithReconnect detect session death and reconnect.
function assertLocoOk(response: LocoPacket, command: string): void {
  if (typeof response.statusCode !== 'number' || !Number.isFinite(response.statusCode)) {
    throw new LocoResponseError(`${command} failed: response status unavailable`, 'transient_or_unknown')
  }
  if (isSyntheticConnectionClose(response)) {
    throw new LocoResponseError(`${command} failed: connection closed`, 'transient_or_unknown', {
      serverStatus: response.statusCode,
      responseStatusSource: 'packet',
    })
  }
  if (response.statusCode !== 0) {
    throw new LocoResponseError(`${command} failed: statusCode=${response.statusCode}`, 'provider_rejection', {
      serverStatus: response.statusCode,
      responseStatusSource: 'packet',
    })
  }
  const bodyStatus = response.body.status
  if (typeof bodyStatus === 'number' && bodyStatus !== 0) {
    throw new LocoResponseError(`${command} failed: body.status=${bodyStatus}`, 'provider_rejection', {
      serverStatus: bodyStatus,
      responseStatusSource: 'body',
    })
  }
}

function formatMember(member: Record<string, unknown>): KakaoMember {
  return {
    user_id: longToString(member.userId),
    nickname: typeof member.nickName === 'string' ? member.nickName : '',
    profile_image_url: nullableString(member.profileImageUrl ?? member.pi),
    full_profile_image_url: nullableString(member.fullProfileImageUrl ?? member.fpi),
    original_profile_image_url: nullableString(member.originalProfileImageUrl ?? member.opi),
    status_message: nullableString(member.statusMessage),
    country_iso: nullableString(member.countryIso),
    user_type: nullableNumber(member.type),
    open_token: nullableNumber(member.opt),
    open_profile_link_id: isNonZeroLong(member.pli) ? longToString(member.pli) : null,
    open_permission: nullableNumber(member.mt),
  }
}

function memberIdKey(member: Record<string, unknown>): string | null {
  const value = member.userId
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? String(value) : null
  }
  if (!value || typeof value !== 'object' || !('low' in value) || !('high' in value)) {
    return null
  }
  const { low, high } = value as {
    low: unknown
    high: unknown
  }
  if (
    !Number.isInteger(low) ||
    !Number.isInteger(high) ||
    (low as number) < -0x80000000 ||
    (low as number) > 0xffffffff ||
    (high as number) < -0x80000000 ||
    (high as number) > 0xffffffff
  ) {
    return null
  }
  const numeric = (BigInt((high as number) >>> 0) << 32n) | BigInt((low as number) >>> 0)
  return numeric > 0n && numeric <= BigInt(Number.MAX_SAFE_INTEGER) ? numeric.toString() : null
}

function mergeMemberRecords(
  primaryMembers: Array<Record<string, unknown>>,
  fallbackMembers: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const merged: Array<Record<string, unknown>> = []
  const indexByUserId = new Map<string, number>()

  const upsert = (member: Record<string, unknown>) => {
    const userId = memberIdKey(member)
    if (!userId) return

    const existingIndex = indexByUserId.get(userId)
    if (existingIndex === undefined) {
      indexByUserId.set(userId, merged.length)
      merged.push(member)
      return
    }

    merged[existingIndex] = { ...member, ...merged[existingIndex] }
  }

  for (const member of primaryMembers) upsert(member)
  for (const member of fallbackMembers) upsert(member)

  return merged
}

function exactMemberRecords(
  value: unknown,
  source: string,
): {
  records: Array<Record<string, unknown>>
  ids: Set<string>
} {
  if (!Array.isArray(value)) {
    throw new Error(`${source} member snapshot missing`)
  }
  const records: Array<Record<string, unknown>> = []
  const ids = new Set<string>()
  for (const raw of value) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`${source} member snapshot invalid`)
    }
    const record = raw as Record<string, unknown>
    const id = memberIdKey(record)
    if (!id || ids.has(id)) {
      throw new Error(`${source} member snapshot invalid`)
    }
    ids.add(id)
    records.push(record)
  }
  return { records, ids }
}

function sameIds(left: Set<string>, right: Set<string>): boolean {
  return left.size === right.size && [...left].every((id) => right.has(id))
}

function subsetIds(subset: Set<string>, superset: Set<string>): boolean {
  return [...subset].every((id) => superset.has(id))
}

// LOCO MEMBER request size used when resolving member ids in batches.
const MEMBER_BATCH_SIZE = 100

// CHATONROOM `mi`: the member id list of the room. Duplicates are collapsed;
// a missing list or a malformed id fails closed.
function roomEntryMemberIds(body: Record<string, unknown>): Set<string> {
  if (!Array.isArray(body.mi)) {
    throw new Error('CHATONROOM member ids missing')
  }
  const ids = new Set<string>()
  for (const value of body.mi) {
    const id = memberIdKey({ userId: value })
    if (!id) {
      throw new Error('CHATONROOM member ids invalid')
    }
    ids.add(id)
  }
  return ids
}

interface MemberSnapshotAttempt {
  activeMembers: number
  records: Array<Record<string, unknown>>
  incompleteReason: KakaoMemberSnapshotIncompleteReason | null
}

function channelMemberView(
  body: Record<string, unknown>,
  expectedChatId: string,
): {
  activeMembers: number
  records: Array<Record<string, unknown>>
  ids: Set<string>
} {
  const info = extractChannelInfo(body, expectedChatId)
  const activeMembers = requiredNonNegativeInteger(info.activeMembersCount, 'activeMembersCount')
  const displayMembers = exactMemberRecords(info.displayMembers ?? [], 'CHATINFO')
  if (displayMembers.records.length > activeMembers) {
    throw new Error('CHATINFO member snapshot invalid')
  }
  return {
    activeMembers,
    ...displayMembers,
  }
}

// Parsed attachment plus the normalized `mentions` lifted out of it. The
// `mentions` key is only present when the message actually tags someone.
function withAttachment(raw: unknown): Pick<KakaoMessage, 'attachment' | 'mentions'> {
  const attachment = parseAttachmentJson(raw)
  const mentions = extractMentions(attachment)
  return mentions ? { attachment, mentions } : { attachment }
}

function formatMessages(
  logs: Array<Record<string, unknown>>,
  count: number,
  chatId: string,
  nameCache: MemberNameCache,
): KakaoMessage[] {
  logs.sort((a, b) => (a.sendAt as number) - (b.sendAt as number))

  return logs.slice(-count).map((log) => formatMessage(log, chatId, nameCache))
}

function formatMessage(log: Record<string, unknown>, chatId: string, nameCache: MemberNameCache): KakaoMessage {
  return {
    log_id: longToString(log.logId),
    type: log.type as number,
    author_id: log.authorId as number,
    author_name: nameCache.lookup(chatId, log.authorId as number),
    message: log.message as string,
    ...withAttachment(log.attachment),
    sent_at: log.sendAt as number,
    ...extractThreadFields(log),
  }
}

function buildMessagePage(
  logs: Array<Record<string, unknown>>,
  count: number,
  cursor: Long,
  protocolComplete: boolean,
  chatId: string,
  nameCache: MemberNameCache,
): KakaoMessagePage {
  const cursorValue = BigInt(cursor.toString())
  const unique = new Map<string, Record<string, unknown>>()

  for (const log of logs) {
    const logId = longToString(log.logId)
    if (BigInt(logId) <= cursorValue) continue
    if (!unique.has(logId)) unique.set(logId, log)
  }

  const ordered = [...unique.entries()].sort(([left], [right]) => {
    const a = BigInt(left)
    const b = BigInt(right)
    return a < b ? -1 : a > b ? 1 : 0
  })
  const selected = ordered.slice(0, count)
  const nextCursor = selected.at(-1)?.[0] ?? null

  return {
    messages: selected.map(([, log]) => formatMessage(log, chatId, nameCache)),
    next_cursor: nextCursor,
    complete: protocolComplete && ordered.length <= count,
  }
}

function buildReplyExtra(
  target: KakaoReplyTarget,
  linkId?: Long | null,
  mentions: KakaoMention[] = [],
): KakaoReplyExtra {
  return {
    attach_only: false,
    attach_type: target.type,
    src_logId: exactInteger(target.log_id).digits,
    src_userId: exactInteger(target.author_id).digits,
    src_message: target.message,
    src_type: target.type,
    src_mentions: [],
    mentions,
    ...(linkId ? { src_linkId: linkId.toString() } : {}),
  }
}

export class KakaoTalkClient {
  private oauthToken: string | null = null
  private userId: string | null = null
  private deviceUuid: string | null = null
  private deviceType: KakaoDeviceType = 'tablet'
  private storedAccount: Pick<KakaoAccountCredentials, 'account_id' | 'auth_method'> | null = null
  private state: SessionState | null = null
  private initPromise: Promise<SessionState> | null = null
  private closed = false
  private nextMessageId: (() => number) | null = null
  private pushHandlers = new Set<KakaoPushHandler>()
  private sessionEventHandlers = new Set<KakaoSessionEventHandler>()
  private nameCache = new MemberNameCache()
  // Typing pulses repeat every few seconds; remember each room's link id lookup
  // (null for regular chats) so a LOGINLIST miss costs one CHATINFO, not one per
  // pulse. The pending promise is stored so overlapping pulses share one lookup.
  private typingLinkIds = new Map<string, Promise<Long | null>>()

  constructor(private readonly options: KakaoTalkClientOptions = {}) {}

  async login(
    credentials?: { oauthToken: string; userId: string; deviceUuid?: string; deviceType?: KakaoDeviceType },
    accountId?: string,
  ): Promise<this> {
    if (credentials) {
      if (!credentials.oauthToken) throw new KakaoTalkError('OAuth token is required', 'missing_token')
      if (!credentials.userId) throw new KakaoTalkError('User ID is required', 'missing_user_id')
      this.storedAccount = null
      this.oauthToken = credentials.oauthToken
      this.userId = credentials.userId
      this.deviceUuid = credentials.deviceUuid ?? `agent-messenger-${credentials.userId}`
      this.deviceType = credentials.deviceType ?? 'tablet'
      return this
    }
    const { ensureKakaoAuth } = await import('./ensure-auth')
    const account = await ensureKakaoAuth(accountId)
    await this.login({
      oauthToken: account.oauth_token,
      userId: account.user_id,
      deviceUuid: account.device_uuid,
      deviceType: account.device_type,
    })
    this.storedAccount = { account_id: account.account_id, auth_method: account.auth_method }
    return this
  }

  // Names the stored account in the -950 recovery command so `--account` callers refresh the
  // account that failed rather than the current one. Direct-credential SDK logins get no CLI hint.
  private invalidAccessTokenMessage(message: string): string {
    const account = this.storedAccount
    if (!account) return message
    if (account.auth_method === 'extract') {
      return `${message}. Account "${account.account_id}" uses an extracted desktop credential, which cannot be refreshed; run "agent-kakaotalk auth login" to re-authenticate.`
    }
    return `${message}. Run "agent-kakaotalk auth refresh --account ${account.account_id}" to renew it, or "agent-kakaotalk auth login" if refresh fails.`
  }

  getCredentials(): { oauthToken: string; userId: string; deviceUuid: string; deviceType: KakaoDeviceType } {
    this.ensureAuth()
    return {
      oauthToken: this.oauthToken!,
      userId: this.userId!,
      deviceUuid: this.deviceUuid!,
      deviceType: this.deviceType,
    }
  }

  private ensureAuth(): void {
    if (this.oauthToken === null) {
      throw new KakaoTalkError('Not authenticated. Call .login() first.', 'not_authenticated')
    }
  }

  private async ensureSession(): Promise<SessionState> {
    this.ensureAuth()
    if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
    if (this.state) return this.state

    // Guard against concurrent init — reuse the in-flight promise
    const isOwner = !this.initPromise
    if (!this.initPromise) {
      this.initPromise = this.connect()
    }

    try {
      const state = await this.initPromise
      // close() may have been called while we were awaiting connect()
      if (this.closed) {
        state.session.close()
        throw new KakaoTalkError('Client is closed', 'client_closed')
      }
      const wasNew = this.state !== state
      this.state = state
      if (isOwner && wasNew) {
        this.emitSessionEvent({ type: 'connected', userId: this.userId! })
      }
      return state
    } catch (error) {
      // Reset so next call retries cleanly; connect() already wraps in KakaoTalkError
      this.state = null
      this.initPromise = null
      throw error
    }
  }

  async acquireSession(): Promise<LocoSession> {
    const state = await this.ensureSession()
    return state.session
  }

  onPush(handler: KakaoPushHandler): () => void {
    this.pushHandlers.add(handler)
    return () => {
      this.pushHandlers.delete(handler)
    }
  }

  onSessionEvent(handler: KakaoSessionEventHandler): () => void {
    this.sessionEventHandlers.add(handler)
    return () => {
      this.sessionEventHandlers.delete(handler)
    }
  }

  isConnected(): boolean {
    return this.state !== null && !this.closed
  }

  private async executeWithReconnect<T>(
    operation: (state: SessionState) => Promise<T>,
    retryOnDisconnect = true,
  ): Promise<T> {
    let state = await this.ensureSession()
    try {
      return await operation(state)
    } catch (error) {
      const sessionLost = this.state?.session !== state.session
      if (!retryOnDisconnect) {
        const unknown = unknownDeliveryError(error, sessionLost)
        if (!unknown) throw error
        if (this.options.retryUnknownDelivery !== true) throw unknown
        // Explicit opt-in accepts duplicate delivery risk. Retry at most once,
        // including media socket loss while the main session remains connected.
        if (!sessionLost) return this.retryUncertainSend(operation, state)
      }
      // Only retry when the session we started with is dead (desktop app eviction,
      // network drop, etc.). Comparing session identity (not just null) handles the case
      // where a concurrent call already reconnected and replaced this.state.
      if (this.state?.session === state.session) throw error

      try {
        state.session.close()
      } catch {}
      // initPromise is intentionally NOT cleared here: a concurrent caller may already
      // be awaiting an in-flight replacement, and starting a parallel one would send a
      // second LOGINLIST with the same duuid — re-introducing the very self-eviction
      // this layer prevents. Lifecycle paths (onClose / invalidateSession) own that field.
      state = await this.ensureSession()
      return retryOnDisconnect ? operation(state) : this.retryUncertainSend(operation, state)
    }
  }

  private async retryUncertainSend<T>(operation: (state: SessionState) => Promise<T>, state: SessionState): Promise<T> {
    try {
      return await operation(state)
    } catch (error) {
      throw unknownDeliveryError(error, this.state?.session !== state.session) ?? error
    }
  }

  private async connect(): Promise<SessionState> {
    this.nextMessageId ??= createMessageIdGenerator(this.deviceUuid!)
    const session = new LocoSession(this.nextMessageId, this.options)
    session.onPush((packet) => this.dispatchPush(session, packet))
    session.onClose(() => {
      session.close()
      if (this.state?.session === session) {
        this.state = null
        this.initPromise = null
        this.emitSessionEvent({ type: 'disconnected' })
      }
    })

    try {
      const syncStateStore = new KakaoSyncStateStore()
      const syncState = await syncStateStore.load(this.deviceUuid!)
      const loginResult = await session.login(
        this.oauthToken!,
        this.userId!,
        this.deviceUuid!,
        syncState,
        this.deviceType,
      )

      const newSyncState = mergeSyncState(syncState, loginResult)
      await syncStateStore.save(this.deviceUuid!, newSyncState)

      this.nameCache.ingest((loginResult.chatDatas ?? []) as ChatData[])

      return { session, loginResult }
    } catch (error) {
      session.close()
      const code = isLoginResponseError(error) ? error.code : 'login_failed'
      const message = error instanceof Error ? error.message : String(error)
      throw new KakaoTalkError(
        code === 'invalid_access_token' ? this.invalidAccessTokenMessage(message) : message,
        code,
        {
          cause: error,
          serverStatus: isLoginResponseError(error) ? error.serverStatus : undefined,
        },
      )
    }
  }

  private dispatchPush(session: LocoSession, packet: LocoPacket): void {
    // Only fan out pushes from the currently adopted session. While state is null
    // (pre-adoption during connect, or post-invalidation during reconnect) the
    // packet is discarded — we never want a not-yet-adopted or already-dead session
    // to reach subscribers and look "live".
    if (this.state?.session !== session) return

    if (packet.method === 'KICKOUT') {
      this.emitSessionEvent({ type: 'kicked', reason: 'Session kicked — another device logged in' })
      this.invalidateSession(session)
      return
    }

    if (packet.method === 'CHANGESVR') {
      for (const handler of this.pushHandlers) {
        try {
          handler(packet)
        } catch {}
      }
      this.invalidateSession(session)
      this.emitSessionEvent({ type: 'disconnected' })
      this.ensureSession().catch(() => {
        // ensureSession already cleared state on failure; subsequent API calls will retry
        // and surface the error. Listeners do not receive 'connected' until a reconnect
        // succeeds, which is the correct outcome.
      })
      return
    }

    for (const handler of this.pushHandlers) {
      try {
        handler(packet)
      } catch {}
    }
  }

  private invalidateSession(session: LocoSession): void {
    if (this.state?.session === session) {
      this.state = null
      this.initPromise = null
    }
    try {
      session.close()
    } catch {}
  }

  private emitSessionEvent(event: KakaoSessionEvent): void {
    for (const handler of this.sessionEventHandlers) {
      try {
        handler(event)
      } catch {}
    }
  }

  async getChats(options?: { all?: boolean; search?: string; resolveTitles?: boolean }): Promise<KakaoChat[]> {
    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const allChats: ChatData[] = []
        const seenChatIds = new Set<string>()

        collectChats((loginResult.chatDatas ?? []) as ChatData[], allChats, seenChatIds)

        // Paginate via LCHATLIST when explicitly requested (--all / --search) OR when
        // the login snapshot is empty. New device registrations often return an empty
        // chatDatas with eof=true because the server has no prior sync state for the
        // device — LCHATLIST fetches the canonical chat list regardless of device history.
        const snapshotEmpty = allChats.length === 0
        if (options?.all || options?.search || snapshotEmpty) {
          let cursor: ChatListResponse = { ...loginResult, lastTokenId: Long.ZERO, lastChatId: Long.ZERO, eof: false }
          let pages = 0
          const requireCompleteList = options?.all === true

          while (pages < MAX_PAGES) {
            if (cursor.eof) break

            const lastTokenId = cursorToLong(cursor.lastTokenId)
            const lastChatId = cursorToLong(cursor.lastChatId)

            const response = await session.getChatList(lastTokenId, lastChatId)
            if (requireCompleteList) assertLocoOk(response, 'LCHATLIST')
            const body = response.body as unknown as ChatListResponse
            if (requireCompleteList && !Array.isArray(body.chatDatas)) {
              throw new Error('LCHATLIST pagination incomplete: chatDatas unavailable')
            }
            const chatDatas = (body.chatDatas ?? []) as ChatData[]
            cursor = body
            pages++

            if (chatDatas.length === 0) {
              if (requireCompleteList && body.eof !== true) {
                throw new Error('LCHATLIST pagination incomplete: empty non-EOF page')
              }
              break
            }

            collectChats(chatDatas, allChats, seenChatIds)
            this.nameCache.ingest(chatDatas)
          }

          if (requireCompleteList && cursor.eof !== true) {
            throw new Error(`LCHATLIST pagination incomplete after ${pages} pages`)
          }
        }

        allChats.sort((a, b) => ((b.o as number) ?? 0) - ((a.o as number) ?? 0))

        const fetchTitle = (chat: ChatData) => this.fetchChatTitle(session, parseLong(longToString(chat.c)), chat)

        // Matching on titles needs every room's title before filtering, so the lookups
        // are paced instead of sent as one burst.
        if (options?.search && options.resolveTitles) {
          const { search } = options
          const titles = await parallelMap(allChats, fetchTitle, SEARCH_TITLE_CONCURRENCY)
          return allChats.flatMap((chat, i) =>
            matchesSearch(chat, search, titles[i]) ? [formatChat(chat, titles[i], this.nameCache)] : [],
          )
        }

        let results = allChats
        if (options?.search) {
          results = allChats.filter((c) => matchesSearch(c, options.search!))
        }

        const titles = options?.resolveTitles ? await Promise.all(results.map(fetchTitle)) : null

        return results.map((chat, i) => formatChat(chat, titles ? titles[i] : null, this.nameCache))
      } catch (error) {
        throw wrapError(error, 'get_chats_failed')
      }
    })
  }

  /**
   * Fetch one chat directly by id via read-only CHATINFO.
   *
   * Unlike `getChats()`, this does not depend on the login-time snapshot or
   * LCHATLIST pagination, so a room first observed from a live push can be
   * resolved without interpreting protocol fields outside this SDK.
   * The returned chat type preserves numeric values and non-empty protocol
   * strings, including DirectChat, MultiChat, PlusChat, MemoChat, OM, and OD;
   * unknown non-empty strings are preserved for forward compatibility.
   */
  async getChat(chatId: string): Promise<KakaoChat> {
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.getChannelInfo(parsedChatId)
        assertLocoOk(response, 'CHATINFO')
        const body = response.body as Record<string, unknown>
        const chatInfo = body.chatInfo
        const isLeftChatInfo =
          chatInfo !== null &&
          typeof chatInfo === 'object' &&
          !Array.isArray(chatInfo) &&
          (chatInfo as Record<string, unknown>).left === true
        if (isLeftChatInfo) {
          extractChannelInfo(body, normalizedChatId)
        }
        if (chatInfo === undefined || chatInfo === null || isLeftChatInfo) {
          throw new KakaoTalkError('CHATINFO response missing chatInfo', 'get_chat_failed', {
            responseFailureKind: 'transient_or_unknown',
            getChatFailureReason: 'chat_info_absent',
          })
        }
        const chat = channelInfoToChatData(body, normalizedChatId)
        this.nameCache.ingest([chat])

        let title = extractTitle(body)
        if (!title && isOpenChat(chat)) {
          const linkId = getOpenLinkId(chat)
          if (linkId) {
            try {
              const openLinkResponse = await session.getOpenLinkInfo([linkId])
              title = extractOpenLinkName(openLinkResponse.body as Record<string, unknown>)
            } catch {
              title = null
            }
          }
        }

        return formatChat(chat, title, this.nameCache)
      } catch (error) {
        throw wrapError(error, 'get_chat_failed', {
          classifyResponseFailure: true,
          classifyGetChatFailure: true,
        })
      }
    })
  }

  /**
   * Resolve the user-set room title via CHATINFO. Returns null on any error
   * (network, malformed response, or no TITLE meta present). Designed to be
   * fire-and-forget per chat — failures don't poison the whole `getChats` call.
   */
  async getChatTitle(chatId: string): Promise<string | null> {
    let parsed: Long
    try {
      parsed = parseLong(chatId)
    } catch {
      return null
    }
    return this.executeWithReconnect(async ({ session, loginResult }) => {
      const chat = (loginResult.chatDatas ?? []).find((c) => String(c.c) === chatId)
      return this.fetchChatTitle(session, parsed, chat)
    })
  }

  private async fetchChatTitle(session: LocoSession, chatId: Long, chat: ChatData | undefined): Promise<string | null> {
    let title: string | null = null
    let info: ChannelInfoData | undefined
    try {
      const response = await session.getChannelInfo(chatId)
      const body = response.body as Record<string, unknown>
      info = (body as ChannelInfoResponse).chatInfo
      title = extractTitle(body)
    } catch {
      title = null
    }

    if (title) return title

    const linkId = getTitleOpenLinkId(chat, info)
    if (!linkId) return null

    try {
      const response = await session.getOpenLinkInfo([linkId])
      return extractOpenLinkName(response.body as Record<string, unknown>)
    } catch {
      return null
    }
  }

  /**
   * Fetch one forward-only, lossless history page after `from`.
   *
   * The page never keeps only the newest `count` entries. If the protocol
   * returns more entries than requested, the oldest entries are returned and
   * `complete` remains false so callers can continue from `next_cursor`.
   */
  async getMessagePage(chatId: string, options?: { count?: number; from?: string }): Promise<KakaoMessagePage> {
    const count = options?.count ?? 100
    if (!Number.isInteger(count) || count < 1 || count > 100) {
      throw new KakaoTalkError('Message page count must be an integer between 1 and 100', 'invalid_message_page_count')
    }
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    const cursor = options?.from ? parseLogId(options.from) : Long.fromNumber(0)

    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.getChatLogs([parsedChatId], [cursor])
        assertLocoOk(response, 'MCHATLOGS')
        const batch = ((response.body.chatLogs ?? []) as Array<Record<string, unknown>>).filter(
          (log) => longToString(log.chatId) === normalizedChatId,
        )

        if (batch.length > 0) {
          return buildMessagePage(batch, count, cursor, response.body.eof === true, normalizedChatId, this.nameCache)
        }

        // CHATINFO is read-only and supplies a fresh lastLogId even for rooms
        // absent from the login snapshot. This avoids CHATONROOM, which can
        // advance server-side unread state.
        const chatInfoResponse = await session.getChannelInfo(parsedChatId)
        assertLocoOk(chatInfoResponse, 'CHATINFO')
        const maxLogId = extractChannelMaxLogId(chatInfoResponse.body as Record<string, unknown>, normalizedChatId)
        if (maxLogId.lessThanOrEqual(cursor)) {
          return { messages: [], next_cursor: null, complete: true }
        }

        const syncResponse = await session.syncMessages(parsedChatId, Math.min(count, 80), cursor, maxLogId)
        assertLocoOk(syncResponse, 'SYNCMSG')
        const syncBatch = ((syncResponse.body.chatLogs ?? []) as Array<Record<string, unknown>>).filter(
          (log) => longToString(log.chatId) === normalizedChatId,
        )
        const maxReturned = findMaxLogId(syncBatch, 'logId')
        const protocolComplete =
          syncResponse.body.isOK === true || (maxReturned !== null && maxReturned.greaterThanOrEqual(maxLogId))

        return buildMessagePage(syncBatch, count, cursor, protocolComplete, normalizedChatId, this.nameCache)
      } catch (error) {
        throw wrapError(error, 'get_message_page_failed')
      }
    })
  }

  async getMessages(chatId: string, options?: { count?: number; from?: string }): Promise<KakaoMessage[]> {
    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const count = options?.count ?? 20
        const cursor = options?.from ? parseLong(options.from) : undefined

        const cid = parseLong(chatId)

        const allMessages: Array<Record<string, unknown>> = []
        const seenLogIds = new Set<string>()
        let cur = cursor ?? Long.fromNumber(0)

        try {
          for (let page = 0; page < MAX_PAGES; page++) {
            const response = await session.getChatLogs([cid], [cur])
            const responseStatus = response.body.status
            if (typeof responseStatus === 'number' && responseStatus !== 0) {
              throw new Error(`MCHATLOGS failed: ${responseStatus}`)
            }

            const batch = ((response.body.chatLogs ?? []) as Array<Record<string, unknown>>).filter(
              (log) => longToString(log.chatId) === chatId,
            )
            if (batch.length === 0) {
              if (allMessages.length === 0) break
              return formatMessages(allMessages, count, chatId, this.nameCache)
            }

            for (const log of batch) {
              const lid = longToString(log.logId)
              if (!seenLogIds.has(lid)) {
                seenLogIds.add(lid)
                allMessages.push(log)
              }
            }

            const maxLog = findMaxLogId(batch, 'logId')
            if (!maxLog || maxLog.equals(cur) || response.body.eof) {
              return formatMessages(allMessages, count, chatId, this.nameCache)
            }

            cur = maxLog
          }
        } catch {
          allMessages.length = 0
          seenLogIds.clear()
          cur = cursor ?? Long.fromNumber(0)
        }

        if (allMessages.length > 0) {
          warn(`[agent-kakaotalk] Warning: message fetch capped at ${MAX_PAGES} pages. Results may be incomplete.`)
          return formatMessages(allMessages, count, chatId, this.nameCache)
        }

        // CHATONROOM represents entering a room and can advance unread state on
        // the server. Use the login-time chat-list watermark for the read-only
        // SYNCMSG fallback instead, and skip sync when the cursor is current.
        const maxLogId = getLoginMaxLogId(loginResult, chatId)
        if (!maxLogId || maxLogId.lessThanOrEqual(cur)) {
          return []
        }

        let reachedEnd = false
        for (let page = 0; page < MAX_PAGES; page++) {
          const response = await session.syncMessages(cid, 80, cur, maxLogId)
          const batch = (response.body.chatLogs ?? []) as Array<Record<string, unknown>>
          if (batch.length === 0) {
            reachedEnd = true
            break
          }

          for (const log of batch) {
            const lid = longToString(log.logId)
            if (!seenLogIds.has(lid)) {
              seenLogIds.add(lid)
              allMessages.push(log)
            }
          }

          const maxLog = findMaxLogId(batch, 'logId')

          if (!maxLog || maxLog.equals(cur) || response.body.isOK) {
            reachedEnd = true
            break
          }
          cur = maxLog
        }
        if (!reachedEnd) {
          warn(`[agent-kakaotalk] Warning: message fetch capped at ${MAX_PAGES} pages. Results may be incomplete.`)
        }

        return formatMessages(allMessages, count, chatId, this.nameCache)
      } catch (error) {
        throw wrapError(error, 'get_messages_failed')
      }
    })
  }

  /**
   * Member snapshot of a chat. By default it is read-only (CHATINFO + GETMEM, each
   * observed twice) and throws `get_member_snapshot_failed` unless the result is
   * confirmed complete. `allowPartial: true` returns a `complete: false` snapshot
   * with an `incomplete_reason` instead. `allowRoomEntry: true` lets an incomplete
   * read-only snapshot be completed through CHATONROOM member ids + MEMBER; CHATONROOM
   * enters the room and can advance the account's unread state.
   */
  async getMemberSnapshot(
    chatId: string,
    options?: KakaoMemberSnapshotOptions & { allowPartial?: false },
  ): Promise<KakaoMemberSnapshot>
  async getMemberSnapshot(
    chatId: string,
    options: KakaoMemberSnapshotOptions,
  ): Promise<KakaoMemberSnapshot | KakaoPartialMemberSnapshot>
  async getMemberSnapshot(
    chatId: string,
    options: KakaoMemberSnapshotOptions = {},
  ): Promise<KakaoMemberSnapshot | KakaoPartialMemberSnapshot> {
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)
    return this.executeWithReconnect(async ({ session }) => {
      try {
        let basis: KakaoMemberSnapshot['consistency_basis'] = 'stable_double_read_chatinfo_getmem'
        let attempt = await this.readOnlyMemberSnapshot(session, parsedChatId, normalizedChatId)
        if (attempt.incompleteReason && options.allowRoomEntry) {
          basis = 'chatonroom_ids_member_batch'
          attempt = await this.roomEntryMemberSnapshot(session, parsedChatId, normalizedChatId)
        }
        const members = attempt.records.map(formatMember)
        if (!attempt.incompleteReason) {
          return {
            chat_id: normalizedChatId,
            active_members: attempt.activeMembers,
            members,
            complete: true,
            consistency_basis: basis,
          }
        }
        if (!options.allowPartial) {
          throw new Error('member_snapshot_changed_or_incomplete')
        }
        return {
          chat_id: normalizedChatId,
          active_members: attempt.activeMembers,
          members,
          complete: false,
          consistency_basis: basis,
          incomplete_reason: attempt.incompleteReason,
        }
      } catch (error) {
        throw wrapError(error, 'get_member_snapshot_failed')
      }
    })
  }

  // Read-only: CHATINFO, GETMEM, CHATINFO, GETMEM. Complete only when the active
  // count, the CHATINFO display members, and the GETMEM id set are stable and the
  // GETMEM record count equals the active count.
  private async readOnlyMemberSnapshot(
    session: LocoSession,
    parsedChatId: Long,
    normalizedChatId: string,
  ): Promise<MemberSnapshotAttempt> {
    const firstChatResponse = await session.getChannelInfo(parsedChatId)
    assertLocoOk(firstChatResponse, 'CHATINFO')
    const firstChat = channelMemberView(firstChatResponse.body as Record<string, unknown>, normalizedChatId)
    const firstMemberResponse = await session.getAllMembers(parsedChatId)
    assertLocoOk(firstMemberResponse, 'GETMEM')
    const firstMembers = exactMemberRecords(firstMemberResponse.body.members, 'GETMEM')
    const secondChatResponse = await session.getChannelInfo(parsedChatId)
    assertLocoOk(secondChatResponse, 'CHATINFO')
    const secondChat = channelMemberView(secondChatResponse.body as Record<string, unknown>, normalizedChatId)
    const secondMemberResponse = await session.getAllMembers(parsedChatId)
    assertLocoOk(secondMemberResponse, 'GETMEM')
    const secondMembers = exactMemberRecords(secondMemberResponse.body.members, 'GETMEM')

    let incompleteReason: KakaoMemberSnapshotIncompleteReason | null = null
    if (
      firstChat.activeMembers !== secondChat.activeMembers ||
      !sameIds(firstChat.ids, secondChat.ids) ||
      !sameIds(firstMembers.ids, secondMembers.ids)
    ) {
      incompleteReason = 'membership_changed'
    } else if (
      secondMembers.records.length !== secondChat.activeMembers ||
      !subsetIds(secondChat.ids, secondMembers.ids)
    ) {
      incompleteReason = 'member_count_mismatch'
    }
    return {
      activeMembers: secondChat.activeMembers,
      records: mergeMemberRecords(secondMembers.records, secondChat.records),
      incompleteReason,
    }
  }

  // Room entry: CHATINFO, GETMEM, CHATONROOM (`mi`), MEMBER for ids GETMEM did not
  // return, then CHATINFO again. Complete only when both CHATINFO observations agree
  // and every CHATONROOM id was resolved into exactly `activeMembersCount` records.
  private async roomEntryMemberSnapshot(
    session: LocoSession,
    parsedChatId: Long,
    normalizedChatId: string,
  ): Promise<MemberSnapshotAttempt> {
    const firstChatResponse = await session.getChannelInfo(parsedChatId)
    assertLocoOk(firstChatResponse, 'CHATINFO')
    const firstChat = channelMemberView(firstChatResponse.body as Record<string, unknown>, normalizedChatId)
    const memberResponse = await session.getAllMembers(parsedChatId)
    assertLocoOk(memberResponse, 'GETMEM')
    const known = exactMemberRecords(memberResponse.body.members, 'GETMEM')
    const roomResponse = await session.getChatInfo(parsedChatId)
    assertLocoOk(roomResponse, 'CHATONROOM')
    const roomIds = roomEntryMemberIds(roomResponse.body as Record<string, unknown>)
    // `mi` may omit the caller's own id; the caller is still an active member.
    if (this.userId && /^[1-9]\d*$/.test(this.userId)) roomIds.add(this.userId)

    const recordsById = new Map<string, Record<string, unknown>>()
    for (const record of known.records) {
      const id = memberIdKey(record)!
      if (roomIds.has(id)) recordsById.set(id, record)
    }
    const missingIds = [...roomIds].filter((id) => !recordsById.has(id))
    for (let offset = 0; offset < missingIds.length; offset += MEMBER_BATCH_SIZE) {
      const batch = missingIds.slice(offset, offset + MEMBER_BATCH_SIZE)
      const response = await session.getMembersByIds(
        parsedChatId,
        batch.map((id) => parseUserId(id)),
      )
      assertLocoOk(response, 'MEMBER')
      const returned = exactMemberRecords(response.body.members, 'MEMBER')
      const requested = new Set(batch)
      for (const record of returned.records) {
        const id = memberIdKey(record)!
        if (requested.has(id)) recordsById.set(id, record)
      }
    }

    const secondChatResponse = await session.getChannelInfo(parsedChatId)
    assertLocoOk(secondChatResponse, 'CHATINFO')
    const secondChat = channelMemberView(secondChatResponse.body as Record<string, unknown>, normalizedChatId)

    let incompleteReason: KakaoMemberSnapshotIncompleteReason | null = null
    if (firstChat.activeMembers !== secondChat.activeMembers || !sameIds(firstChat.ids, secondChat.ids)) {
      incompleteReason = 'membership_changed'
    } else if (
      recordsById.size !== roomIds.size ||
      roomIds.size !== secondChat.activeMembers ||
      !subsetIds(secondChat.ids, roomIds)
    ) {
      incompleteReason = 'member_count_mismatch'
    }
    return {
      activeMembers: secondChat.activeMembers,
      records: mergeMemberRecords(
        [...recordsById.values()],
        secondChat.records.filter((record) => roomIds.has(memberIdKey(record)!)),
      ),
      incompleteReason,
    }
  }

  async getMembers(chatId: string): Promise<KakaoMember[]> {
    try {
      return (await this.getMemberSnapshot(chatId)).members
    } catch (error) {
      if (error instanceof KakaoTalkError && error.code === 'get_member_snapshot_failed') {
        throw new KakaoTalkError(error.message, 'get_members_failed', {
          cause: error,
          serverStatus: error.serverStatus,
        })
      }
      throw error
    }
  }

  async getMembersByIds(chatId: string, userIds: string[]): Promise<KakaoMember[]> {
    if (userIds.length === 0) return []
    const parsedChatId = parseChatId(chatId)
    const memberIds = userIds.map((id) => parseUserId(id))
    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.getMembersByIds(parsedChatId, memberIds)
        assertLocoOk(response, 'MEMBER')
        const members = (response.body.members ?? []) as Array<Record<string, unknown>>
        return members.map(formatMember)
      } catch (error) {
        throw wrapError(error, 'get_members_failed')
      }
    })
  }

  async sendMessage(
    chatId: string,
    text: string,
    options?: KakaoWriteOptions & { replyTo?: KakaoReplyTarget; mentions?: KakaoMentionInput[] },
  ): Promise<KakaoSendResult> {
    const writeOptions: KakaoWriteOptions = {}
    for (const key of ['silence', 'noSeen', 'scope', 'threadId', 'extra'] as const) {
      if (options?.[key] !== undefined) Object.assign(writeOptions, { [key]: options[key] })
    }
    const hasWriteOptions = Object.keys(writeOptions).length > 0
    const replyTo = options?.replyTo
    const replyLinkId = replyTo?.link_id !== undefined ? parseReplyLinkId(replyTo.link_id) : undefined

    // Resolve mentions before touching the network so a missing `@name` never
    // sends an untagged message.
    let mentions: KakaoMention[] = []
    if (options?.mentions && options.mentions.length > 0) {
      try {
        mentions = buildMentions(text, options.mentions)
      } catch (cause) {
        throw new KakaoTalkError((cause as Error).message, 'invalid_mention', { cause })
      }
    }

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const response = replyTo
          ? await session.sendReply(
              parseLong(chatId),
              text,
              buildReplyExtra(
                replyTo,
                replyLinkId ?? (await resolveOpenLinkId(session, loginResult, chatId)),
                mentions,
              ),
              ...(hasWriteOptions ? [writeOptions] : []),
            )
          : mentions.length > 0
            ? await session.sendMessage(parseLong(chatId), text, mentions, ...(hasWriteOptions ? [writeOptions] : []))
            : hasWriteOptions
              ? await session.sendMessage(parseLong(chatId), text, undefined, writeOptions)
              : await session.sendMessage(parseLong(chatId), text)
        assertSendConnectionOpen(response)
        return formatSendResult(response, chatId)
      } catch (error) {
        throw wrapError(error, 'send_message_failed')
      }
    }, false)
  }

  async sendTyping(chatId: string, opts?: { linkId?: string }): Promise<KakaoTypingResult> {
    const parsedChatId = parseChatId(chatId)
    const explicitLinkId = opts?.linkId !== undefined ? parseLinkId(opts.linkId) : undefined

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        // Open chats reject ACTION without the room's link id, which KakaoChat does
        // not expose, so resolve it here unless the caller supplied one.
        let parsedLinkId = explicitLinkId
        if (parsedLinkId === undefined) {
          try {
            parsedLinkId = (await this.resolveTypingLinkId(session, loginResult, parsedChatId)) ?? undefined
          } catch (error) {
            // Rooms first seen in live pushes can be missing from LOGINLIST. If
            // CHATINFO fails for one while the session survives, still send the
            // pulse without a link id, which is all a regular chat needs. A lost
            // session or a known open chat keeps the error (and the reconnect path).
            const normalizedChatId = longToString(parsedChatId)
            const known = (loginResult.chatDatas ?? []).some((chat) => longToString(chat.c) === normalizedChatId)
            if (this.state?.session !== session || known) throw error
          }
        }
        const response = await session.sendTyping(parsedChatId, parsedLinkId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session — matches the markRead pattern.
        if (response.statusCode !== 0) {
          throw new Error(`ACTION failed: statusCode=${response.statusCode}`)
        }
        return {
          success: true,
          status_code: response.statusCode,
          chat_id: chatId,
        }
      } catch (error) {
        throw wrapError(error, 'send_typing_failed')
      }
    })
  }

  async sendAttachment(
    chatId: string,
    data: Uint8Array | Buffer,
    filename: string,
    mimeType?: string,
  ): Promise<KakaoSendResult>
  async sendAttachment(chatId: string, attachments: ReadonlyArray<AttachmentInput>): Promise<KakaoSendResult>
  async sendAttachment(
    chatId: string,
    dataOrAttachments: Uint8Array | Buffer | ReadonlyArray<AttachmentInput>,
    filename?: string,
    mimeType?: string,
  ): Promise<KakaoSendResult> {
    const inputs: ReadonlyArray<AttachmentInput> = Array.isArray(dataOrAttachments)
      ? dataOrAttachments
      : [{ data: dataOrAttachments, filename: filename!, mime: mimeType }]
    const plan = planAttachments(inputs)
    switch (plan.kind) {
      case 'single':
        return this.dispatchSingleAttachment(chatId, plan.resolved)
      case 'multiphoto':
        return this.sendMultiPhoto(
          chatId,
          plan.items.map((it) => ({ data: it.data, filename: it.filename })),
        )
      case 'sequential': {
        let last: KakaoSendResult | null = null
        for (const r of plan.resolved) {
          const result = await this.dispatchSingleAttachment(chatId, r)
          if (!result.success) return result
          last = result
        }
        return last!
      }
    }
  }

  private dispatchSingleAttachment(chatId: string, r: ResolvedAttachment): Promise<KakaoSendResult> {
    switch (r.kind) {
      case 'photo':
        return this.sendPhoto(chatId, r.data, r.filename)
      case 'video':
        return this.sendVideo(chatId, r.data, r.filename)
      case 'audio':
        return this.sendAudio(chatId, r.data, r.filename)
      case 'file':
        return this.sendFile(chatId, r.data, r.filename, r.mime)
    }
  }

  async sendPhoto(chatId: string, photo: Uint8Array | Buffer, filename = 'image.jpg'): Promise<KakaoSendResult> {
    this.ensureAuth()
    const data = photo instanceof Uint8Array ? photo : new Uint8Array(photo)
    const dim = detectImageDimensions(data)
    const checksum = await sha1Hex(data)
    const ext = filename.includes('.') ? filename.split('.').pop()! : 'jpg'

    return this.sendMediaViaLoco({
      chatId,
      data,
      msgType: KAKAO_MESSAGE_TYPE.PHOTO,
      filename,
      checksum,
      extension: ext,
      width: dim.width,
      height: dim.height,
      errorCode: 'send_photo_failed',
    })
  }

  async sendVideo(chatId: string, video: Uint8Array | Buffer, filename = 'video.mp4'): Promise<KakaoSendResult> {
    this.ensureAuth()
    const data = video instanceof Uint8Array ? video : new Uint8Array(video)
    const checksum = await sha1Hex(data)
    const ext = filename.includes('.') ? filename.split('.').pop()! : 'mp4'

    return this.sendMediaViaLoco({
      chatId,
      data,
      msgType: KAKAO_MESSAGE_TYPE.VIDEO,
      filename,
      checksum,
      extension: ext,
      errorCode: 'send_video_failed',
    })
  }

  async sendAudio(chatId: string, audio: Uint8Array | Buffer, filename = 'audio.m4a'): Promise<KakaoSendResult> {
    this.ensureAuth()
    const data = audio instanceof Uint8Array ? audio : new Uint8Array(audio)
    const checksum = await sha1Hex(data)
    const ext = filename.includes('.') ? filename.split('.').pop()! : 'm4a'

    return this.sendMediaViaLoco({
      chatId,
      data,
      msgType: KAKAO_MESSAGE_TYPE.AUDIO,
      filename,
      checksum,
      extension: ext,
      errorCode: 'send_audio_failed',
    })
  }

  async sendFile(
    chatId: string,
    file: Uint8Array | Buffer,
    filename: string,
    mimeType = 'application/octet-stream',
  ): Promise<KakaoSendResult> {
    void mimeType
    this.ensureAuth()
    const data = file instanceof Uint8Array ? file : new Uint8Array(file)
    const checksum = await sha1Hex(data)
    const ext = filename.includes('.') ? filename.split('.').pop()! : ''

    return this.sendMediaViaLoco({
      chatId,
      data,
      msgType: KAKAO_MESSAGE_TYPE.FILE,
      filename,
      checksum,
      extension: ext,
      errorCode: 'send_file_failed',
    })
  }

  async sendMultiPhoto(
    chatId: string,
    photos: Array<{ data: Uint8Array | Buffer; filename?: string }>,
  ): Promise<KakaoSendResult> {
    this.ensureAuth()
    if (photos.length < 2) {
      throw new KakaoTalkError(
        'sendMultiPhoto requires at least 2 photos; use sendPhoto for a single image',
        'send_multi_photo_failed',
      )
    }

    const prepared = await Promise.all(
      photos.map(async (p, i) => {
        const bytes = p.data instanceof Uint8Array ? p.data : new Uint8Array(p.data)
        const filename = p.filename ?? `image-${i + 1}.jpg`
        const dim = detectImageDimensions(bytes)
        const checksum = (await sha1Hex(bytes)).toLowerCase()
        const ext = filename.includes('.') ? filename.split('.').pop()! : 'jpg'
        return { bytes, filename, dim, checksum, ext }
      }),
    )

    const parsedChatId = parseChatId(chatId)

    return this.executeWithReconnect(async ({ session }) => {
      try {
        if (this.options.directAlbumUpload === true) {
          const { os, appVersion } = getLocoDeviceConfig(this.deviceType)
          const { Authorization, 'User-Agent': userAgent } = this.talkApiRequest().headers
          const headers = {
            Authorization: Authorization!,
            'User-Agent': userAgent!,
            'talk-agent': `${os === 'mac' ? 'macos' : os}/${appVersion}`,
            'talk-language': LANG,
          }
          const uploaded: KakaoDirectPhoto[] = []
          for (const p of prepared) {
            const photo = await uploadPhotoDirect({
              chatId,
              userId: this.userId!,
              data: p.bytes,
              extension: p.ext,
              mimeType: p.dim.mimeType,
              headers,
            }).catch(throwAlbumNotSent)
            uploaded.push({ ...photo, width: p.dim.width, height: p.dim.height })
          }
          const response = await session.sendPhotos(parsedChatId, uploaded).catch((error: unknown) => {
            if (error instanceof LocoNotConnectedError) throwAlbumNotSent(error)
            throw error
          })
          assertSendConnectionOpen(response)
          return formatSendResult(response, chatId)
        }

        const mshipResp = await session.shipMultiMedia(
          parsedChatId,
          KAKAO_MESSAGE_TYPE.MULTIPHOTO,
          prepared.map((p) => p.bytes.byteLength),
          prepared.map((p) => p.checksum),
          prepared.map((p) => p.ext),
        )

        if (mshipResp.statusCode !== 0) {
          throw new KakaoTalkError(`MSHIP rejected (status ${mshipResp.statusCode})`, 'send_multi_photo_failed')
        }

        const body = mshipResp.body as Record<string, unknown>
        const kl = body.kl as string[] | undefined
        const vhl = body.vhl as string[] | undefined
        const pl = body.pl as number[] | undefined
        if (
          !kl ||
          !vhl ||
          !pl ||
          kl.length !== prepared.length ||
          vhl.length !== prepared.length ||
          pl.length !== prepared.length
        ) {
          throw new KakaoTalkError(
            `MSHIP response arrays do not match prepared.length=${prepared.length}: ` +
              `kl=${kl?.length} vhl=${vhl?.length} pl=${pl?.length}`,
            'send_multi_photo_failed',
          )
        }

        const uploads = await Promise.all(
          prepared.map((p, i) =>
            uploadMultiMediaEntry({
              shipToken: kl[i]!,
              shipHost: vhl[i]!,
              shipPort: pl[i]!,
              chatId: parsedChatId,
              msgType: KAKAO_MESSAGE_TYPE.MULTIPHOTO,
              userId: this.userId!,
              filename: p.filename,
              data: p.bytes,
              width: p.dim.width,
              height: p.dim.height,
              deviceType: this.deviceType,
            }).catch(throwAlbumNotSent),
          ),
        )

        for (const [i, upload] of uploads.entries()) {
          const status = upload.postStatusCode !== 0 ? upload.postStatusCode : readResponseStatus(upload.completePacket)
          if (status !== 0) {
            // -1 marks a missing reply or a closed connection, not a server status.
            const serverStatus = status === -1 ? undefined : status
            const reason = serverStatus === undefined ? 'not acknowledged' : `status ${serverStatus}`
            throw new AlbumNotSentError(
              `Photo ${i + 1} of ${prepared.length} failed to upload (${reason}); album not sent`,
              'send_multi_photo_failed',
              { serverStatus },
            )
          }
        }

        const extra: KakaoMultiPhotoExtra = {
          kl,
          wl: prepared.map((p) => p.dim.width),
          hl: prepared.map((p) => p.dim.height),
          mtl: prepared.map((p) => p.dim.mimeType),
          sl: prepared.map((p) => p.bytes.byteLength),
          csl: prepared.map((p) => p.checksum),
          cmtl: prepared.map(() => ''),
        }

        const forwardResp = await session.forwardChat(
          parsedChatId,
          KAKAO_MESSAGE_TYPE.MULTIPHOTO,
          extra as unknown as Record<string, unknown>,
        )

        assertSendConnectionOpen(forwardResp)
        return formatSendResult(forwardResp, chatId)
      } catch (error) {
        throw wrapError(error, 'send_multi_photo_failed')
      }
    }, false)
  }

  private async sendMediaViaLoco(opts: {
    chatId: string
    data: Uint8Array
    msgType: number
    filename: string
    checksum: string
    extension: string
    width?: number
    height?: number
    errorCode: string
  }): Promise<KakaoSendResult> {
    const parsedChatId = parseChatId(opts.chatId)
    return this.executeWithReconnect(async ({ session }) => {
      try {
        const shipResp = await session.shipMedia(
          parsedChatId,
          opts.msgType,
          opts.data.byteLength,
          opts.checksum,
          opts.extension,
        )

        if (shipResp.statusCode !== 0) {
          throw new KakaoTalkError(`SHIP rejected (status ${shipResp.statusCode})`, opts.errorCode)
        }

        const body = shipResp.body as Record<string, unknown>
        const shipToken = body.k as string | undefined
        const shipHost = body.vh as string | undefined
        const shipPort = body.p as number | undefined

        if (typeof shipToken !== 'string' || typeof shipHost !== 'string' || typeof shipPort !== 'number') {
          throw new KakaoTalkError(
            `SHIP response missing fields: k=${shipToken} vh=${shipHost} p=${shipPort}`,
            opts.errorCode,
          )
        }

        const uploadRes = await uploadMediaToLoco({
          shipToken,
          shipHost,
          shipPort,
          chatId: parsedChatId,
          msgType: opts.msgType,
          userId: this.userId!,
          filename: opts.filename,
          data: opts.data,
          width: opts.width,
          height: opts.height,
          deviceType: this.deviceType,
        })

        assertSendConnectionOpen(uploadRes.completePacket)
        if (uploadRes.postStatusCode === 0 && uploadRes.completePacket === null) {
          throw new KakaoTalkError(
            'Upload was not acknowledged; delivery is unknown. Check history before resending.',
            'delivery_unknown',
          )
        }
        const completeBody = uploadRes.completePacket?.body as Record<string, unknown> | undefined
        const chatLog = completeBody?.chatLog as Record<string, unknown> | undefined
        return formatSendResult(
          {
            statusCode:
              uploadRes.postStatusCode !== 0 ? uploadRes.postStatusCode : (uploadRes.completePacket?.statusCode ?? -1),
            body: { ...chatLog, status: completeBody?.status },
          },
          opts.chatId,
        )
      } catch (error) {
        throw wrapError(error, opts.errorCode)
      }
    }, false)
  }

  /**
   * Advance the read watermark for `chatId` up to and including `logId`.
   * The caller decides open vs normal: pass `opts.linkId` for open chats
   * (오픈채팅) and omit it for normal chats. Open chats without a `linkId`
   * are rejected by the server with a non-zero `body.status` — this method
   * does not auto-detect.
   */
  async markRead(chatId: string, logId: string, opts?: { linkId?: string }): Promise<KakaoMarkReadResult> {
    const parsedChatId = parseChatId(chatId)
    const parsedWatermark = parseLogId(logId)
    const parsedLinkId = opts?.linkId !== undefined ? parseLinkId(opts.linkId) : undefined

    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.markRead(parsedChatId, parsedWatermark, parsedLinkId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session. The NOTIREAD command result lives in body.status.
        if (response.statusCode !== 0) {
          throw new Error(`NOTIREAD failed: statusCode=${response.statusCode}`)
        }
        const bodyStatus = typeof response.body.status === 'number' ? response.body.status : 0
        return {
          success: bodyStatus === 0,
          status_code: bodyStatus,
          chat_id: chatId,
          watermark: logId,
        }
      } catch (error) {
        throw wrapError(error, 'mark_read_failed')
      }
    })
  }

  /**
   * Per-member read watermarks for a chat, from CHATONROOM. Note that CHATONROOM
   * is the room-entry command: the server may clear the caller's own unread count
   * for this chat (see #315), so do not call it from passive polling. The server
   * returns watermarks only on the first CHATONROOM for a chat per LOCO session;
   * a repeat call throws `get_read_watermarks_failed`. Seed once, then apply
   * DECUNREAD `read` events (watermark only moves forward).
   */
  async getReadWatermarks(chatId: string): Promise<KakaoReadWatermarks> {
    const parsedChatId = parseChatId(chatId)
    return this.executeWithReconnect(async ({ session }) => {
      try {
        const response = await session.getChatInfo(parsedChatId)
        assertLocoOk(response, 'CHATONROOM')
        return extractReadWatermarks(response.body as Record<string, unknown>, longToString(parsedChatId))
      } catch (error) {
        throw wrapError(error, 'get_read_watermarks_failed')
      }
    })
  }

  async leaveChat(chatId: string): Promise<KakaoLeaveChatResult> {
    const parsedChatId = parseChatId(chatId)

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const response = await session.leaveChat(parsedChatId)
        // Throw on transport-level failure (incl. synthetic { statusCode: -1 }
        // from LocoConnection.handleClose) so executeWithReconnect retries on
        // a fresh session. The LEAVE command result lives in statusCode.
        if (response.statusCode !== 0) {
          throw new Error(`LEAVE failed: statusCode=${response.statusCode}`)
        }
        // Evict the departed chat from in-memory caches so subsequent getChats()
        // calls do not return stale entries for this room.  Normalize via
        // longToString(parsedChatId) so the cache key matches the canonical
        // format used by the server (e.g. "0100" → "100").
        const normalizedChatId = longToString(parsedChatId)
        const raw = (loginResult.chatDatas ?? []) as ChatData[]
        const idx = raw.findIndex((c) => longToString(c.c) === normalizedChatId)
        if (idx !== -1) raw.splice(idx, 1)
        this.nameCache.forget(normalizedChatId)
        this.typingLinkIds.delete(normalizedChatId)
        return {
          success: true,
          status_code: 0,
          chat_id: chatId,
        }
      } catch (error) {
        throw wrapError(error, 'leave_chat_failed')
      }
    })
  }

  /**
   * Kick a member from an open chat (KICKMEM). This cannot be undone: the member
   * is removed and blocked from rejoining through the room's link until
   * `unkickMember` clears them from the kick list. Requires host or co-host
   * permission; the server reports a rejection as `success: false` with a
   * non-zero `status_code`. Throws `not_open_chat` for regular chats.
   */
  async kickMember(chatId: string, userId: string): Promise<KakaoKickMemberResult> {
    const parsedChatId = parseChatId(chatId)
    const parsedUserId = parseUserId(userId)
    const normalizedChatId = longToString(parsedChatId)

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const linkId = await requireOpenLinkId(session, loginResult, normalizedChatId)
        const response = await session.kickMember(parsedChatId, linkId, parsedUserId)
        const status = moderationStatus(response, 'KICKMEM')
        return {
          success: status === 0,
          status_code: status,
          chat_id: chatId,
          user_id: userId,
        }
      } catch (error) {
        throw wrapError(error, 'kick_member_failed')
      }
    })
  }

  /**
   * List members kicked from an open chat (KLSYNC). Kicked members cannot rejoin
   * through the room's link until removed with `unkickMember`.
   */
  async getKickList(chatId: string): Promise<KakaoKickList> {
    const parsedChatId = parseChatId(chatId)
    const normalizedChatId = longToString(parsedChatId)

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const linkId = await requireOpenLinkId(session, loginResult, normalizedChatId)
        const response = await session.getKickList(linkId)
        const status = moderationStatus(response, 'KLSYNC')
        const raw = status === 0 ? response.body.kickMembers : undefined
        // The KLSYNC response shape is unverified against a live server. Fail loudly
        // instead of reporting an empty list when the field is missing or renamed.
        if (status === 0 && !Array.isArray(raw)) {
          throw new LocoResponseError('KLSYNC failed: kickMembers missing from response', 'transient_or_unknown')
        }
        const members = Array.isArray(raw)
          ? raw
              .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
              .map(formatKickedMember)
              .filter((member): member is KakaoKickedMember => member !== null)
          : []
        return {
          success: status === 0,
          status_code: status,
          chat_id: chatId,
          members,
        }
      } catch (error) {
        throw wrapError(error, 'get_kick_list_failed')
      }
    })
  }

  /**
   * Remove a member from an open chat's kick list (KLDELITEM) so they can rejoin
   * through the room's link. This does not add them back to the room.
   */
  async unkickMember(chatId: string, userId: string): Promise<KakaoUnkickMemberResult> {
    const parsedChatId = parseChatId(chatId)
    const parsedUserId = parseUserId(userId)
    const normalizedChatId = longToString(parsedChatId)

    return this.executeWithReconnect(async ({ session, loginResult }) => {
      try {
        const linkId = await requireOpenLinkId(session, loginResult, normalizedChatId)
        const response = await session.deleteKickListItem(linkId, parsedChatId, parsedUserId)
        const status = moderationStatus(response, 'KLDELITEM')
        return {
          success: status === 0,
          status_code: status,
          chat_id: chatId,
          user_id: userId,
        }
      } catch (error) {
        throw wrapError(error, 'unkick_member_failed')
      }
    })
  }

  /**
   * Add a KakaoTalk Channel (pf.kakao.com/_xxxx) and return its 1:1 chat room (PlusChat).
   *
   * A channel room is not created with LOCO `CREATE`: the server rejects it (-405) for a
   * channel the account has not added, and for an added channel it creates a separate
   * DirectChat the channel never reads. Adding the channel (`friends/add`) makes the server
   * create the PlusChat and return its id as `friend.directChatId`; adding an already-added
   * channel returns the same room. Adding a channel subscribes the account to its messages,
   * as it does in the app.
   *
   * `channel` is the `_xxxx` id from the channel URL or the channel's numeric user ID. It is
   * always resolved through the public channel profile first, so a regular user's ID is
   * rejected instead of being added as a friend.
   */
  async openChannelChat(channel: string): Promise<KakaoChannelChat> {
    this.ensureAuth()
    if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
    if (!/^(_[A-Za-z0-9]+|\d+)$/.test(channel)) {
      throw new KakaoTalkError(
        `Invalid channel: ${channel}. Pass the _xxxx id from a pf.kakao.com/_xxxx URL or the channel's numeric user ID.`,
        'invalid_channel',
      )
    }
    try {
      const profileRes = await fetch(`${CHANNEL_PROFILE_URL}/${channel}`)
      if (!profileRes.ok && profileRes.status !== 404) {
        throw new KakaoTalkError(
          `Looking up channel ${channel} failed: HTTP ${profileRes.status}`,
          'channel_lookup_failed',
        )
      }
      const profileBody = profileRes.ok
        ? (parseJsonPreservingIntegers(await profileRes.text()) as {
            cards?: Array<{ key?: string; profile?: { id?: unknown; name?: unknown } }>
          })
        : null
      const profile = profileBody?.cards?.find((card) => card.key === 'profile')?.profile
      if (profile?.id === undefined || profile.id === null) {
        throw new KakaoTalkError(`KakaoTalk Channel ${channel} not found`, 'channel_not_found')
      }
      const channelUserId = exactInteger(profile.id).digits

      // close() may have been called while the profile lookup was pending; adding subscribes the account.
      if (this.closed) throw new KakaoTalkError('Client is closed', 'client_closed')
      await runPreSendHook({
        version: 1,
        platform: 'kakaotalk',
        account: this.userId ?? undefined,
        action: 'join',
        target: { id: channelUserId, kind: 'channel' },
      })
      const { baseUrl, headers } = this.talkApiRequest()
      const addRes = await fetch(`${baseUrl}/friends/add/${channelUserId}.json?pa=`, { headers })
      if (!addRes.ok) {
        throw new KakaoTalkError(`Adding channel ${channel} failed: HTTP ${addRes.status}`, 'add_channel_failed')
      }
      const added = parseJsonPreservingIntegers(await addRes.text()) as {
        status?: number
        friend?: { directChatId?: unknown; nickName?: unknown }
      }
      if (added.status !== 0) {
        throw new KakaoTalkError(`Adding channel ${channel} failed: status ${added.status}`, 'add_channel_failed', {
          serverStatus: added.status,
        })
      }
      const directChatId = added.friend?.directChatId
      if (directChatId === undefined || directChatId === null || String(directChatId) === '0') {
        throw new KakaoTalkError(`Channel ${channel} has no 1:1 chat room`, 'channel_chat_missing')
      }
      const name = added.friend?.nickName ?? profile.name
      return {
        chat_id: exactInteger(directChatId).digits,
        channel_user_id: channelUserId,
        channel_name: typeof name === 'string' && name ? name : null,
      }
    } catch (error) {
      throw wrapError(error, 'open_channel_chat_failed')
    }
  }

  private talkApiRequest(): { baseUrl: string; headers: Record<string, string> } {
    const deviceConfig = getLocoDeviceConfig(this.deviceType)
    const isPC = deviceConfig.os !== 'android'
    return {
      baseUrl: `https://katalk.kakao.com/${isPC ? 'mac' : 'android'}`,
      headers: {
        Authorization: `${this.oauthToken}-${this.deviceUuid}`,
        A: `${deviceConfig.os}/${deviceConfig.appVersion}/${LANG}`,
        'User-Agent': isPC
          ? `KT/${deviceConfig.appVersion} Md/${PC_OS_NAME} ${LANG}`
          : `KT/${deviceConfig.appVersion} An/13 ${LANG}`,
        Accept: '*/*',
        'Accept-Language': LANG,
      },
    }
  }

  async getProfile(): Promise<KakaoProfile> {
    this.ensureAuth()
    try {
      const { baseUrl, headers } = this.talkApiRequest()
      const [profileRes, settingsRes] = await Promise.all([
        fetch(`${baseUrl}/profile3/me.json`, { headers }),
        fetch(`${baseUrl}/account/more_settings.json?since=0&lang=ko`, { headers }),
      ])

      if (!profileRes.ok) {
        throw new KakaoTalkError(`Profile request failed: ${profileRes.status}`, 'profile_request_failed')
      }

      const profileData = (await profileRes.json()) as Record<string, unknown>
      const profile = profileData.profile as Record<string, unknown> | undefined

      let accountDisplayId: string | null = null
      let accountEmail: string | null = null
      let pstnNumber: string | null = null
      let emailVerified: boolean | null = null
      if (settingsRes.ok) {
        const settingsData = (await settingsRes.json()) as Record<string, unknown>
        accountDisplayId = (settingsData.accountDisplayId as string) || null
        accountEmail = (settingsData.accountEmail as string) || null
        pstnNumber = (settingsData.pstnNumber as string) || null
        emailVerified = typeof settingsData.emailVerified === 'boolean' ? settingsData.emailVerified : null
      }

      return {
        user_id: this.userId!,
        nickname: (profile?.nickName as string) || '',
        profile_image_url: (profile?.profileImageUrl as string) || null,
        original_profile_image_url: (profile?.originalProfileImageUrl as string) || null,
        background_image_url: (profile?.backgroundImageUrl as string) || null,
        original_background_image_url: (profile?.originalBackgroundImageUrl as string) || null,
        fullname: (profile?.fullname as string) || null,
        status_message: (profile?.statusMessage as string) || null,
        account_display_id: accountDisplayId,
        account_email: accountEmail,
        pstn_number: pstnNumber,
        email_verified: emailVerified,
      }
    } catch (error) {
      throw wrapError(error, 'get_profile_failed')
    }
  }

  close(): void {
    this.closed = true
    if (this.state) {
      this.state.session.close()
    } else if (this.initPromise) {
      this.initPromise.then((s) => s.session.close()).catch(() => {})
    }
    this.state = null
    this.initPromise = null
    this.pushHandlers.clear()
    this.sessionEventHandlers.clear()
    this.nameCache.clear()
    this.typingLinkIds.clear()
  }

  private resolveTypingLinkId(
    session: LocoSession,
    loginResult: LoginListResponse,
    parsedChatId: Long,
  ): Promise<Long | null> {
    const chatId = longToString(parsedChatId)
    const cached = this.typingLinkIds.get(chatId)
    if (cached) return cached
    const lookup = resolveOpenLinkId(session, loginResult, chatId)
    this.typingLinkIds.set(chatId, lookup)
    // Evict a failed lookup so the next pulse retries, unless LEAVE or close
    // already dropped this entry and a newer lookup replaced it.
    lookup.catch(() => {
      if (this.typingLinkIds.get(chatId) === lookup) this.typingLinkIds.delete(chatId)
    })
    return lookup
  }

  lookupAuthorName(chatId: string, authorId: number): string | null {
    return this.nameCache.lookup(chatId, authorId)
  }
}
