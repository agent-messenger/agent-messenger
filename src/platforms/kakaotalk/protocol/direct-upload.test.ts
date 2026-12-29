import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'

import * as hooks from '@/shared/pre-send-hook'

import { uploadPhotoDirect } from './direct-upload'

const API = 'https://talk-pilsner.kakao.com/messaging/files/v1'
const STORAGE = 'https://storage.kakao.com/upload'
const PREPARED = {
  url: STORAGE,
  resource: 'path/res-1',
  resourceType: 'vk',
  chunkSize: 2,
  uploadKey: '1:abcd',
  needReady: false,
}

const originalFetch = globalThis.fetch
let requests: Array<{ url: string; init: RequestInit }>
let responses: Response[]

function upload() {
  return uploadPhotoDirect({
    chatId: '9007199254740993',
    userId: '1',
    data: new Uint8Array([1, 2, 3]),
    extension: 'jpg',
    mimeType: 'image/jpeg',
    headers: { Authorization: 'token-device' },
  })
}

describe('uploadPhotoDirect', () => {
  beforeEach(() => {
    requests = []
    responses = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      requests.push({ url, init })
      const response = responses.shift()
      if (!response) throw new Error(`Unexpected request: ${url}`)
      return response
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('uploads vk photos as multipart chunks and returns the issued upload key as hfac', async () => {
    responses = [Response.json(PREPARED), new Response(), new Response()]

    expect(await upload()).toEqual({ resource: 'path/res-1', resourceType: 'vk', hfac: '1:abcd' })
    expect(requests.map((r) => [r.init.method, r.url])).toEqual([
      ['POST', `${API}/prepare`],
      ['POST', STORAGE],
      ['POST', STORAGE],
    ])
    expect(requests[0]!.init.body).toBe('{"chatId":9007199254740993,"mediaType":"image","size":3,"extension":"jpg"}')

    const forms = requests.slice(1).map((r) => r.init.body as FormData)
    const files = forms.map((form) => form.get('file_1') as File)
    expect(forms.map((form) => form.get('offset'))).toEqual(['0', '2'])
    expect(files.map((file) => [file.name, file.type])).toEqual([
      ['res-1', 'image/jpeg'],
      ['res-1', 'image/jpeg'],
    ])
    expect(await Promise.all(files.map(async (file) => [...(await file.bytes())]))).toEqual([[1, 2], [3]])
  })

  it('refuses redirects, which could resend the photo or token over plain HTTP', async () => {
    responses = [Response.json(PREPARED), new Response(), new Response()]
    await upload()
    expect(requests.map((r) => r.init.redirect)).toEqual(['error', 'error', 'error'])
  })

  it('uploads vt photos with one PUT and passes the transcode job to ready', async () => {
    responses = [
      Response.json({ ...PREPARED, resourceType: 'vt', needReady: true }),
      Response.json({ transcode: [{ tjob: 'job-0' }] }),
      Response.json({ status: 1 }),
    ]
    await upload()

    expect(requests[1]!.init.method).toBe('PUT')
    expect(new Headers(requests[1]!.init.headers).get('Content-Type')).toBe('image/jpeg')
    expect(JSON.parse(requests[2]!.init.body as string)).toMatchObject({ resourceType: 'vt', jobId: 'job-0' })
  })

  it.each([
    ['sends', 'https://storage.kakao.com/upload', 'token-device'],
    ['withholds', 'https://storage.example.com/upload', null],
    ['withholds', 'https://kakao.com.example.com/upload', null],
  ])('%s account credentials when storage is %s', async (_label, url, expected) => {
    responses = [Response.json({ ...PREPARED, url, chunkSize: 0 }), new Response()]
    await upload()

    expect(new Headers(requests[1]!.init.headers).get('Authorization')).toBe(expected)
  })

  it('sends no request when the pre-send hook denies the upload', async () => {
    const hook = spyOn(hooks, 'runPreSendHook').mockRejectedValue(new hooks.PreSendDeniedError('denied'))
    try {
      await expect(upload()).rejects.toMatchObject({ code: 'PRE_SEND_DENIED' })
      expect(requests).toHaveLength(0)
    } finally {
      hook.mockRestore()
    }
  })

  it('polls ready until the server reports the photo is done', async () => {
    responses = [
      Response.json({ ...PREPARED, chunkSize: 0, needReady: true }),
      new Response(),
      Response.json({ status: 4, interval: 1, jobId: 'job-1', maxWaitSeconds: 30 }),
      Response.json({ status: 1 }),
    ]
    await upload()

    const ready = requests.slice(2).map((r) => JSON.parse(r.init.body as string))
    expect(ready[0]).toEqual({
      chatId: expect.any(Number),
      mediaType: 'image',
      resource: 'path/res-1',
      resourceType: 'vk',
      uploadKey: '1:abcd',
    })
    expect(ready[1]).toMatchObject({ prevStatus: 4, jobId: 'job-1' })
    expect(requests[2]!.init.body).toContain('"chatId":9007199254740993')
  })

  it('waits the default interval when the server sends a non-positive one', async () => {
    responses = [
      Response.json({ ...PREPARED, chunkSize: 0, needReady: true }),
      new Response(),
      Response.json({ status: 4, interval: 0, maxWaitSeconds: 1 }),
    ]
    await expect(upload()).rejects.toThrow('not ready in time')
    expect(requests).toHaveLength(3)
  })

  it('gives up when the next poll would exceed maxWaitSeconds', async () => {
    responses = [
      Response.json({ ...PREPARED, chunkSize: 0, needReady: true }),
      new Response(),
      Response.json({ status: 4, interval: 5000, maxWaitSeconds: 1 }),
    ]
    await expect(upload()).rejects.toThrow('not ready in time')
  })

  it.each([
    ['prepare is rejected', [new Response(null, { status: 403 })], 'prepare failed: HTTP 403'],
    ['prepare omits a field', [Response.json({ ...PREPARED, uploadKey: undefined })], 'missing url'],
    [
      'the storage URL is not https',
      [Response.json({ ...PREPARED, url: 'http://storage.example.com' })],
      'missing url',
    ],
    ['the storage type is unknown', [Response.json({ ...PREPARED, resourceType: 'zz' })], 'Unsupported storage type'],
    ['storage rejects the bytes', [Response.json(PREPARED), new Response(null, { status: 500 })], 'HTTP 500'],
  ])('throws when %s', async (_label, queued, message) => {
    responses = queued
    await expect(upload()).rejects.toThrow(message)
  })
})
