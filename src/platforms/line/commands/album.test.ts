import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LineClient } from '../client'
import { albumCommand } from './album'

const originalConsoleLog = console.log
const spies: Array<ReturnType<typeof spyOn>> = []
let consoleLogSpy: ReturnType<typeof mock>
let outDir: string

class ProcessExit extends Error {}

function output(): any {
  return JSON.parse(consoleLogSpy.mock.calls[0][0])
}

beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'line-album-'))
  spies.push(
    spyOn(LineClient.prototype, 'login').mockImplementation(async function (this: LineClient) {
      return this
    }),
    spyOn(LineClient.prototype, 'close').mockImplementation(() => {}),
    spyOn(LineClient.prototype, 'getAlbums').mockResolvedValue([
      {
        album_id: 'a1',
        chat_id: 'chat-1',
        title: 'Trip',
        photo_count: 2,
        owner_id: 'u2',
        created_at: '2023-11-14T22:13:20.000Z',
        updated_at: '2023-11-14T22:14:20.000Z',
      },
    ]),
    spyOn(LineClient.prototype, 'getAlbumPhotos').mockResolvedValue([
      { photo_id: 'ph1', object_id: 'obj.1', owner_id: 'u2', created_at: '2023-11-14T22:13:20.000Z' },
      { photo_id: 'ph2', object_id: 'obj.2', owner_id: 'u2', created_at: '2023-11-14T22:13:21.000Z' },
    ]),
    spyOn(LineClient.prototype, 'downloadAlbumPhoto').mockImplementation(async (_chatId, _albumId, objectId) => ({
      data: new TextEncoder().encode(objectId),
      contentType: 'image/png',
    })),
  )
  consoleLogSpy = mock((..._args: unknown[]) => {})
  console.log = consoleLogSpy
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  console.log = originalConsoleLog
  rmSync(outDir, { recursive: true, force: true })
})

it('album list: prints albums', async () => {
  await albumCommand.parseAsync(['node', 'album', 'list', 'chat-1'])

  expect(LineClient.prototype.getAlbums).toHaveBeenCalledWith('chat-1')
  expect(output()[0].title).toBe('Trip')
  expect(LineClient.prototype.close).toHaveBeenCalledTimes(1)
})

it('album photos: prints photos of one album', async () => {
  await albumCommand.parseAsync(['node', 'album', 'photos', 'chat-1', 'a1'])

  expect(LineClient.prototype.getAlbumPhotos).toHaveBeenCalledWith('chat-1', 'a1')
  expect(output()[0].object_id).toBe('obj.1')
})

it('album download: downloads every photo in album order with the album context', async () => {
  await albumCommand.parseAsync(['node', 'album', 'download', 'chat-1', 'a1', '-o', outDir])

  expect((LineClient.prototype.downloadAlbumPhoto as ReturnType<typeof mock>).mock.calls).toEqual([
    ['chat-1', 'a1', 'obj.1'],
    ['chat-1', 'a1', 'obj.2'],
  ])
  expect(readdirSync(outDir).sort()).toEqual(['001-obj_1.png', '002-obj_2.png'])
  expect(readFileSync(join(outDir, '002-obj_2.png'), 'utf8')).toBe('obj.2')
  expect(output().files.map((file: { object_id: string }) => file.object_id)).toEqual(['obj.1', 'obj.2'])
})

it('album download: reports a failed photo and continues with the rest', async () => {
  spies.push(
    spyOn(LineClient.prototype, 'downloadAlbumPhoto').mockImplementation(async (_chatId, _albumId, objectId) => {
      if (objectId === 'obj.1') throw new Error('HTTP 403')
      return { data: new TextEncoder().encode(objectId), contentType: 'image/png' }
    }),
  )

  await albumCommand.parseAsync(['node', 'album', 'download', 'chat-1', 'a1', '-o', outDir])

  expect(readdirSync(outDir)).toEqual(['002-obj_2.png'])
  const result = output()
  expect(result.files.map((file: { object_id: string }) => file.object_id)).toEqual(['obj.2'])
  expect(result.errors).toEqual([{ object_id: 'obj.1', error: 'HTTP 403' }])
})

it('album download: fails with album_unverified when the photo count is unknown', async () => {
  // given: one run where the album is missing from the list, one where it has no count
  spies.push(
    spyOn(process, 'exit').mockImplementation(() => {
      throw new ProcessExit()
    }),
    spyOn(process.stderr, 'write').mockImplementation(() => true),
  )
  const getAlbums = LineClient.prototype.getAlbums as ReturnType<typeof mock>
  getAlbums.mockResolvedValueOnce([])
  getAlbums.mockResolvedValueOnce([
    {
      album_id: 'a1',
      chat_id: 'chat-1',
      title: 'Trip',
      owner_id: 'u2',
      created_at: '2023-11-14T22:13:20.000Z',
      updated_at: '2023-11-14T22:14:20.000Z',
    },
  ])

  // when
  for (let run = 0; run < 2; run++) {
    await expect(albumCommand.parseAsync(['node', 'album', 'download', 'chat-1', 'a1', '-o', outDir])).rejects.toThrow(
      ProcessExit,
    )
  }

  // then
  const errors = (process.stderr.write as ReturnType<typeof mock>).mock.calls.map((call) => String(call[0]))
  expect(errors.filter((line) => line.includes('album_unverified'))).toHaveLength(2)
  expect(LineClient.prototype.downloadAlbumPhoto).not.toHaveBeenCalled()
  expect(readdirSync(outDir)).toEqual([])
})

it('album download: fails with album_incomplete instead of saving a partial album', async () => {
  // given: the album reports more photos than the listing returned
  spies.push(
    spyOn(LineClient.prototype, 'getAlbums').mockResolvedValue([
      {
        album_id: 'a1',
        chat_id: 'chat-1',
        title: 'Trip',
        photo_count: 3,
        owner_id: 'u2',
        created_at: '2023-11-14T22:13:20.000Z',
        updated_at: '2023-11-14T22:14:20.000Z',
      },
    ]),
    spyOn(process, 'exit').mockImplementation(() => {
      throw new ProcessExit()
    }),
    spyOn(process.stderr, 'write').mockImplementation(() => true),
  )

  // when
  await expect(albumCommand.parseAsync(['node', 'album', 'download', 'chat-1', 'a1', '-o', outDir])).rejects.toThrow(
    ProcessExit,
  )

  // then
  expect(process.stderr.write).toHaveBeenCalledWith(expect.stringContaining('album_incomplete'))
  expect(LineClient.prototype.downloadAlbumPhoto).not.toHaveBeenCalled()
  expect(readdirSync(outDir)).toEqual([])
})
