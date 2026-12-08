import { describe, expect, it, mock } from 'bun:test'

import { LineClient } from './client'
import type { LineMessageMedia, LineMessageMediaError } from './types'

type FetchCall = { url: string; headers: Record<string, string>; redirect?: string }

function chatClient(
  messages: unknown[],
  opts?: { e2ee?: (msg: any) => Promise<File | null>; obsName?: string; body?: Uint8Array; contentType?: string },
) {
  const calls: FetchCall[] = []
  const client = new LineClient()
  const getMessageObsMetadata = mock(async () => ({ name: opts?.obsName ?? 'from-obs.bin' }))
  ;(client as any).client = {
    base: {
      request: { endpoint: 'legy.line-apps.com', getHeader: () => ({ 'x-line-access': 'auth' }) },
      talk: {
        getServerTime: async () => 1,
        getPreviousMessagesV2WithRequest: async () => messages,
      },
      obs: { downloadMediaByE2EE: mock(opts?.e2ee ?? (async () => null)), getMessageObsMetadata },
      fetch: mock(async (url: string, init: { headers: Record<string, string>; redirect?: string }) => {
        calls.push({ url, headers: init.headers, ...(init.redirect && { redirect: init.redirect }) })
        return new Response(opts?.body ?? new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          headers: { 'content-type': opts?.contentType ?? 'image/jpeg' },
        })
      }),
    },
  }
  return { client, calls, getMessageObsMetadata }
}

async function collect(results: AsyncIterable<LineMessageMedia | LineMessageMediaError>) {
  const media: LineMessageMedia[] = []
  const errors: LineMessageMediaError[] = []
  for await (const item of results) {
    if ('error' in item) errors.push(item)
    else media.push(item)
  }
  return { media, errors }
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2])
// An MP4-family container header ("....ftypM4A "), shared by .mp4 and .m4a.
const FTYP_M4A = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20])
const e2eeImage = (id: string) => ({
  id,
  contentType: 'IMAGE',
  chunks: ['a', 'b', 'c', 'd', 'e'],
  contentMetadata: { e2eeVersion: '2', OID: `oid-${id}`, SID: 'emi' },
})

describe('downloadMessageMedia()', () => {
  it('decrypts Letter-Sealing images with their own key metadata, oldest first', async () => {
    // given: history comes newest first
    const seen: unknown[] = []
    const { client } = chatClient([e2eeImage('m2'), { id: 'text', contentType: 'NONE', text: 'hi' }, e2eeImage('m1')], {
      e2ee: async (msg) => {
        seen.push(msg.contentMetadata)
        return new File([JPEG], 'undefined')
      },
    })

    // when
    const { media, errors } = await collect(client.downloadMessageMedia('cRoom'))

    // then
    expect(errors).toEqual([])
    expect(seen).toEqual([
      { e2eeVersion: '2', OID: 'oid-m1', SID: 'emi' },
      { e2eeVersion: '2', OID: 'oid-m2', SID: 'emi' },
    ])
    expect(media.map((m) => m.message_id)).toEqual(['m1', 'm2'])
    expect(media[0]).toMatchObject({ content_type: 'IMAGE', mimeType: 'image/jpeg' })
    expect(media[0].fileName).toBeUndefined()
  })

  it('downloads plain media from talk/m/<messageId> with LINE auth headers', async () => {
    const { client, calls } = chatClient([{ id: 'p1', contentType: 'IMAGE', contentMetadata: {} }])

    const { media } = await collect(client.downloadMessageMedia('cRoom'))

    expect(calls).toEqual([{ url: 'https://obs.line-apps.com/r/talk/m/p1', headers: { 'x-line-access': 'auth' } }])
    expect(media[0].mimeType).toBe('image/jpeg')
  })

  it('follows a DOWNLOAD_URL on a LINE media host without auth headers or redirects', async () => {
    const { client, calls } = chatClient([
      { id: 'p1', contentType: 'IMAGE', contentMetadata: { DOWNLOAD_URL: 'https://stickershop.line-scdn.net/p1' } },
    ])

    await collect(client.downloadMessageMedia('cRoom'))

    expect(calls).toEqual([{ url: 'https://stickershop.line-scdn.net/p1', headers: {}, redirect: 'error' }])
  })

  it('ignores a DOWNLOAD_URL outside LINE media hosts and uses OBS instead', async () => {
    const urls = [
      'https://cdn.example.com/p',
      'http://obs.line-apps.com/p',
      'https://obs.line-apps.com.attacker.example/p',
      'https://192.168.0.10/p',
      'https://obs.line-apps.com:8443/p',
      'not a url',
    ]
    const { client, calls } = chatClient(
      urls.map((url, i) => ({ id: `p${i}`, contentType: 'IMAGE', contentMetadata: { DOWNLOAD_URL: url } })),
    )

    await collect(client.downloadMessageMedia('cRoom'))

    expect(calls.map((call) => call.url)).toEqual(
      urls.map((_, i) => `https://obs.line-apps.com/r/talk/m/p${i}`).reverse(),
    )
    expect(calls.every((call) => call.headers['x-line-access'] === 'auth')).toBe(true)
  })

  it('falls back to OBS metadata for the name of a plain FILE without FILE_NAME', async () => {
    const { client, getMessageObsMetadata } = chatClient([{ id: 'f1', contentType: 'FILE', contentMetadata: {} }], {
      obsName: 'minutes.docx',
      contentType: 'application/octet-stream',
      body: new Uint8Array([0x50, 0x4b, 3, 4]),
    })

    const { media } = await collect(client.downloadMessageMedia('cRoom'))

    expect(getMessageObsMetadata).toHaveBeenCalledWith({ messageId: 'f1' })
    expect(media[0].fileName).toBe('minutes.docx')
  })

  it('keeps the original file name for FILE messages', async () => {
    const { client } = chatClient([{ ...e2eeImage('f1'), contentType: 'FILE' }], {
      e2ee: async () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'report.pdf'),
    })

    const { media } = await collect(client.downloadMessageMedia('cRoom'))

    expect(media[0]).toMatchObject({ mimeType: 'application/pdf', fileName: 'report.pdf' })
  })

  it('does not classify an M4A sent as a FILE as video', async () => {
    const { client } = chatClient([{ ...e2eeImage('f1'), contentType: 'FILE' }], {
      e2ee: async () => new File([FTYP_M4A], 'recording.m4a'),
    })

    const { media } = await collect(client.downloadMessageMedia('cRoom'))

    expect(media[0]).toMatchObject({ mimeType: 'application/octet-stream', fileName: 'recording.m4a' })
  })

  it('fetches the next attachment only after the previous result is consumed', async () => {
    const { client, calls } = chatClient([
      { id: 'p2', contentType: 'IMAGE', contentMetadata: {} },
      { id: 'p1', contentType: 'IMAGE', contentMetadata: {} },
    ])
    const results = client.downloadMessageMedia('cRoom')

    const first = await results.next()

    expect((first.value as LineMessageMedia).message_id).toBe('p1')
    expect(calls).toHaveLength(1)
    await results.next()
    expect(calls).toHaveLength(2)
  })

  it('reports per-message failures instead of aborting', async () => {
    const { client } = chatClient([e2eeImage('bad'), e2eeImage('good')], {
      e2ee: async (msg) => {
        if (msg.id === 'bad') throw new Error('NoE2EEKey')
        return new File([JPEG], 'x.jpg')
      },
    })

    const { media, errors } = await collect(client.downloadMessageMedia('cRoom'))

    expect(media.map((m) => m.message_id)).toEqual(['good'])
    expect(errors).toEqual([{ message_id: 'bad', error: 'NoE2EEKey' }])
  })

  it('rejects explicit IDs that are not media and fails on IDs outside the window', async () => {
    const { client } = chatClient([{ id: 't1', contentType: 'NONE', text: 'hi' }])

    const { errors } = await collect(client.downloadMessageMedia('cRoom', { messageIds: ['t1'] }))
    expect(errors[0].error).toContain('not a media message')

    await expect(
      collect(client.downloadMessageMedia('cRoom', { messageIds: ['zzz'], count: 5 })),
    ).rejects.toMatchObject({ code: 'message_not_found' })
  })
})
