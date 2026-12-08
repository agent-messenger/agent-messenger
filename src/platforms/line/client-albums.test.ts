import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { CONFIG_DIR_ENV_VAR } from '@/shared/utils/config-dir'

import { LineClient } from './client'

let configDir: string
const originalConfigDir = process.env[CONFIG_DIR_ENV_VAR]

// The client persists channel tokens under the config dir; keep them out of the real one.
beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'line-test-'))
  process.env[CONFIG_DIR_ENV_VAR] = configDir
})

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env[CONFIG_DIR_ENV_VAR]
  else process.env[CONFIG_DIR_ENV_VAR] = originalConfigDir
  rmSync(configDir, { recursive: true, force: true })
})

function fakeClient(respond: () => Response) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = []
  const approve = mock(async () => ({ channelAccessToken: 'album-token' }))
  const client = new LineClient()
  ;(client as any).client = {
    base: {
      request: {
        endpoint: 'legy.line-apps.com',
        userAgent: 'ua',
        systemType: 'sys',
        getHeader: () => ({ 'x-line-access': 'auth' }),
      },
      authToken: 'auth',
      profile: { mid: 'uSelf' },
      channel: { approveChannelAndIssueChannelToken: approve },
      fetch: mock(async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, headers: init.headers })
        return respond()
      }),
    },
  }
  return { client, calls, approve }
}

const json = (body: unknown) => () => new Response(JSON.stringify(body))

describe('albums', () => {
  it('lists albums with numeric strings converted', async () => {
    const { client, calls } = fakeClient(
      json({
        code: 0,
        result: {
          items: [
            {
              id: 'a1',
              title: 'Trip',
              photoCount: '3',
              owner: { mid: 'uBob' },
              created: '1700000000000',
              lastPosted: '1700000060000',
            },
          ],
        },
      }),
    )

    const albums = await client.getAlbums('cRoom')

    expect(calls[0].url).toBe('https://legy.line-apps.com/ext/album/api/v3/albums?homeId=cRoom')
    expect(albums).toEqual([
      {
        album_id: 'a1',
        chat_id: 'cRoom',
        title: 'Trip',
        photo_count: 3,
        owner_id: 'uBob',
        created_at: '2023-11-14T22:13:20.000Z',
        updated_at: '2023-11-14T22:14:20.000Z',
      },
    ])
  })

  it('omits photo_count when the gateway reports none or an invalid one', async () => {
    const album = { id: 'a1', title: 'Trip', owner: { mid: 'uBob' }, created: '1700000000000' }
    const { client } = fakeClient(
      json({
        code: 0,
        result: { items: [album, { ...album, id: 'a2', photoCount: 'n/a' }, { ...album, id: 'a3', photoCount: 0 }] },
      }),
    )

    const albums = await client.getAlbums('cRoom')

    expect(albums.map((a) => a.photo_count)).toEqual([undefined, undefined, 0])
  })

  it('lists album photos', async () => {
    const { client, calls } = fakeClient(
      json({
        code: 0,
        result: {
          items: [
            { id: 'ph1', oid: 'obj.1', owner: { mid: 'uBob' }, width: '800', height: '600', created: '1700000000000' },
          ],
        },
      }),
    )

    const photos = await client.getAlbumPhotos('cRoom', 'a1')

    expect(calls[0].url).toBe('https://legy.line-apps.com/ext/album/api/v3/photos/a1?homeId=cRoom')
    expect(photos).toEqual([
      {
        photo_id: 'ph1',
        object_id: 'obj.1',
        owner_id: 'uBob',
        width: 800,
        height: 600,
        created_at: '2023-11-14T22:13:20.000Z',
      },
    ])
  })

  it('downloads album photos with the album channel token, issued once', async () => {
    const { client, calls, approve } = fakeClient(
      () => new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'content-type': 'image/jpeg' } }),
    )

    const first = await client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1')
    await client.downloadAlbumPhoto('cRoom', 'a1', 'obj.2')

    expect(calls.map((call) => call.url)).toEqual([
      'https://obs.line-apps.com/r/album/a/obj.1',
      'https://obs.line-apps.com/r/album/a/obj.2',
    ])
    for (const call of calls) {
      expect(call.headers).toMatchObject({
        'x-line-access': 'auth',
        'x-line-album': 'a1',
        'x-line-mid': 'cRoom',
        'x-line-channeltoken': 'album-token',
      })
    }
    expect(approve).toHaveBeenCalledTimes(1)
    expect(approve).toHaveBeenCalledWith({ channelId: '1375220249' })
    expect(first.contentType).toBe('image/jpeg')
    expect(Array.from(first.data)).toEqual([0xff, 0xd8, 0xff])
  })

  it('issues a fresh album token after login swaps the session', async () => {
    // given: a download as account A, then the same LineClient signed in as account B
    const jpeg = () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } })
    const a = fakeClient(jpeg)
    const b = fakeClient(jpeg)
    b.approve.mockImplementation(async () => ({ channelAccessToken: 'album-token-b' }))
    ;(b.client as any).client.base.authToken = 'auth-b'
    await a.client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1')
    ;(a.client as any).client = (b.client as any).client

    // when
    await a.client.downloadAlbumPhoto('cRoom', 'a1', 'obj.2')

    // then
    expect(b.approve).toHaveBeenCalledTimes(1)
    expect(b.calls[0].headers['x-line-channeltoken']).toBe('album-token-b')
  })

  it('shares one in-flight token approval across concurrent downloads', async () => {
    const { client, calls, approve } = fakeClient(
      () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }),
    )
    const approval = Promise.withResolvers<{ channelAccessToken: string }>()
    approve.mockImplementation(() => approval.promise)

    const downloads = [
      client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1'),
      client.downloadAlbumPhoto('cRoom', 'a1', 'obj.2'),
    ]
    approval.resolve({ channelAccessToken: 'album-token' })
    await Promise.all(downloads)

    expect(approve).toHaveBeenCalledTimes(1)
    expect(calls.map((call) => call.headers['x-line-channeltoken'])).toEqual(['album-token', 'album-token'])
  })

  it('retries the token approval after a rejected one', async () => {
    const { client, approve } = fakeClient(
      () => new Response(new Uint8Array([1]), { headers: { 'content-type': 'image/jpeg' } }),
    )
    approve.mockImplementationOnce(async () => {
      throw new Error('approval failed')
    })

    await expect(client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1')).rejects.toMatchObject({ code: 'download_failed' })
    await client.downloadAlbumPhoto('cRoom', 'a1', 'obj.1')

    expect(approve).toHaveBeenCalledTimes(2)
  })

  it('surfaces gateway errors as LineError', async () => {
    const { client } = fakeClient(json({ code: 500, message: 'temporary error' }))

    await expect(client.getAlbums('cRoom')).rejects.toMatchObject({ code: 'timeline_request_failed' })
  })
})
