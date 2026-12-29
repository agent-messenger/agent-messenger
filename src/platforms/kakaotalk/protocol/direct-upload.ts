import { runPreSendHook } from '@/shared/pre-send-hook'
import { exactInteger, stringifyWithExactIntegers } from '@/shared/utils/exact-json'

// HTTPS file API that replaced MSHIP/MPOST in current official clients. Traced
// statically from the Android client; not verified against the live server.
// See protocol/NOTICE.md.
const FILES_API = 'https://talk-pilsner.kakao.com/messaging/files/v1'
const REQUEST_TIMEOUT_MS = 60_000
const READY_DONE = 1
const DEFAULT_READY_INTERVAL_MS = 5_000
const DEFAULT_READY_WAIT_SECONDS = 60

export interface DirectUploadOptions {
  chatId: string
  userId: string
  data: Uint8Array
  extension: string
  mimeType: string
  headers: Record<string, string>
}

// `hfac` is the upload key issued by `prepare`, not a hash of the content.
export interface DirectUploadResult {
  resource: string
  resourceType: string
  hfac: string
}

export async function uploadPhotoDirect(opts: DirectUploadOptions): Promise<DirectUploadResult> {
  await runPreSendHook({
    version: 1,
    platform: 'kakaotalk',
    action: 'upload',
    account: opts.userId,
    target: { id: opts.chatId },
  })

  const target = { chatId: exactInteger(opts.chatId), mediaType: 'image' }
  const prepared = await postFilesApi('prepare', opts.headers, {
    ...target,
    size: opts.data.byteLength,
    extension: opts.extension,
  })
  const { url, resource, resourceType, uploadKey, chunkSize } = prepared
  if (
    typeof url !== 'string' ||
    !url.startsWith('https://') ||
    typeof resource !== 'string' ||
    typeof resourceType !== 'string' ||
    typeof uploadKey !== 'string'
  ) {
    throw new Error('Upload prepare response is missing url, resource, resourceType, or uploadKey')
  }

  const headers = storageHeaders(url, opts.headers)
  let jobId: string | undefined
  if (resourceType === 'vk') {
    await uploadChunks(url, resource, typeof chunkSize === 'number' ? chunkSize : 0, opts, headers)
  } else if (resourceType === 'vt' || resourceType === 'vtl') {
    jobId = await uploadWhole(url, opts, headers)
  } else {
    throw new Error(`Unsupported storage type: ${resourceType}`)
  }

  if (prepared.needReady === true) {
    await waitUntilReady(opts.headers, { ...target, resource, resourceType, uploadKey }, jobId)
  }
  return { resource, resourceType, hfac: uploadKey }
}

// Official clients authenticate to storage with the account token. The URL comes
// from the server, so the token only goes to Kakao's own domain.
function storageHeaders(url: string, headers: Record<string, string>): Record<string, string> {
  return new URL(url).hostname.endsWith('.kakao.com') ? headers : {}
}

async function uploadChunks(
  url: string,
  resource: string,
  chunkSize: number,
  { data, mimeType }: DirectUploadOptions,
  headers: Record<string, string>,
): Promise<void> {
  const step = chunkSize > 0 ? chunkSize : data.byteLength
  const filename = resource.slice(resource.lastIndexOf('/') + 1)
  for (let offset = 0; offset < data.byteLength; offset += step) {
    const form = new FormData()
    const chunk = data.slice(offset, offset + step) as Uint8Array<ArrayBuffer>
    form.append('file_1', new Blob([chunk], { type: mimeType }), filename)
    form.append('offset', String(offset))
    await sendToStorage(url, { method: 'POST', headers, body: form })
  }
}

async function uploadWhole(
  url: string,
  { data, mimeType }: DirectUploadOptions,
  headers: Record<string, string>,
): Promise<string | undefined> {
  const response = await sendToStorage(url, {
    method: 'PUT',
    headers: { ...headers, 'Content-Type': mimeType },
    body: data as Uint8Array<ArrayBuffer>,
  })
  const { transcode } = (await response.json()) as { transcode?: Array<{ tjob?: string }> }
  return transcode?.[0]?.tjob
}

async function sendToStorage(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })
  if (!response.ok) throw new Error(`Photo storage upload failed: HTTP ${response.status}`)
  return response
}

async function waitUntilReady(
  headers: Record<string, string>,
  target: Record<string, unknown>,
  jobId: string | undefined,
): Promise<void> {
  const startedAt = Date.now()
  let prevStatus: number | undefined
  while (true) {
    const ready = await postFilesApi('ready', headers, { ...target, prevStatus, jobId })
    if (ready.status === READY_DONE) return
    if (typeof ready.status === 'number' && ready.status >= 0) prevStatus = ready.status
    if (typeof ready.jobId === 'string') jobId = ready.jobId

    const interval =
      typeof ready.interval === 'number' && ready.interval > 0 ? ready.interval : DEFAULT_READY_INTERVAL_MS
    const maxWaitSeconds = typeof ready.maxWaitSeconds === 'number' ? ready.maxWaitSeconds : DEFAULT_READY_WAIT_SECONDS
    if (Date.now() - startedAt + interval > maxWaitSeconds * 1_000) {
      throw new Error(`Uploaded photo was not ready in time (status ${prevStatus})`)
    }
    await new Promise((resolve) => setTimeout(resolve, interval))
  }
}

async function postFilesApi(
  path: 'prepare' | 'ready',
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${FILES_API}/${path}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
    body: stringifyWithExactIntegers(body),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Upload ${path} failed: HTTP ${response.status}`)
  return (await response.json()) as Record<string, unknown>
}
