import { afterEach, beforeEach, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { LineClient } from '../client'
import type { LinePost } from '../types'
import { extensionFor } from './media-files'
import { postCommand } from './post'

const originalConsoleLog = console.log

const POST: LinePost = {
  post_id: 'p1',
  chat_id: 'chat-1',
  author_id: 'u1',
  author_name: 'Alice',
  text: 'Building notice',
  media: [
    { type: 'PHOTO', object_id: 'oid=1', service_name: 'privnote', obs_namespace: 'post' },
    { type: 'PHOTO', object_id: 'oid=2', service_name: 'privnote', obs_namespace: 'post' },
  ],
  created_at: '2023-11-14T22:13:20.000Z',
}

const spies: Array<ReturnType<typeof spyOn>> = []
let consoleLogSpy: ReturnType<typeof mock>
let outDir: string

class ProcessExit extends Error {}

function mockExit(): void {
  spies.push(
    spyOn(process, 'exit').mockImplementation(() => {
      throw new ProcessExit()
    }),
    spyOn(process.stderr, 'write').mockImplementation(() => true),
  )
}

function output(): any {
  return JSON.parse(consoleLogSpy.mock.calls[0][0])
}

beforeEach(() => {
  outDir = mkdtempSync(join(tmpdir(), 'line-post-'))
  spies.push(
    spyOn(LineClient.prototype, 'login').mockImplementation(async function (this: LineClient) {
      return this
    }),
    spyOn(LineClient.prototype, 'close').mockImplementation(() => {}),
    spyOn(LineClient.prototype, 'getPosts').mockResolvedValue([POST]),
    spyOn(LineClient.prototype, 'getPost').mockResolvedValue(POST),
    spyOn(LineClient.prototype, 'downloadPostMedia').mockImplementation(async (media) => ({
      data: new TextEncoder().encode(media.object_id),
      contentType: 'image/jpeg',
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

it('post list: passes count and prints posts', async () => {
  await postCommand.parseAsync(['node', 'post', 'list', 'chat-1', '-n', '5'])

  expect(LineClient.prototype.getPosts).toHaveBeenCalledWith('chat-1', { count: 5 })
  expect(output()[0].post_id).toBe('p1')
  expect(LineClient.prototype.close).toHaveBeenCalledTimes(1)
})

it('post get: prints one post', async () => {
  await postCommand.parseAsync(['node', 'post', 'get', 'chat-1', 'p1'])

  expect(LineClient.prototype.getPost).toHaveBeenCalledWith('chat-1', 'p1')
  expect(output().text).toBe('Building notice')
})

it('post download: writes every media file with safe, ordered names', async () => {
  await postCommand.parseAsync(['node', 'post', 'download', 'chat-1', 'p1', '-o', outDir])

  expect(readdirSync(outDir).sort()).toEqual(['001-oid_1.jpg', '002-oid_2.jpg'])
  expect(readFileSync(join(outDir, '001-oid_1.jpg'), 'utf8')).toBe('oid=1')
  const result = output()
  expect(result.files).toHaveLength(2)
  expect(result.files[0]).toMatchObject({ object_id: 'oid=1', content_type: 'image/jpeg', size: 5 })
})

it('post list: rejects malformed counts before logging in', async () => {
  mockExit()

  for (const count of ['abc', '20abc', '0', '-1', '1.5']) {
    await expect(postCommand.parseAsync(['node', 'post', 'list', 'chat-1', '-n', count])).rejects.toThrow(ProcessExit)
  }

  expect(LineClient.prototype.login).not.toHaveBeenCalled()
  expect(LineClient.prototype.getPosts).not.toHaveBeenCalled()
})

it('post download: preserves a pre-existing file and still saves the rest', async () => {
  // given
  writeFileSync(join(outDir, '001-oid_1.jpg'), 'keep')

  // when
  await postCommand.parseAsync(['node', 'post', 'download', 'chat-1', 'p1', '-o', outDir])

  // then
  expect(readFileSync(join(outDir, '001-oid_1.jpg'), 'utf8')).toBe('keep')
  expect(readFileSync(join(outDir, '002-oid_2.jpg'), 'utf8')).toBe('oid=2')
  const result = output()
  expect(result.files.map((f: { object_id: string }) => f.object_id)).toEqual(['oid=2'])
  expect(result.errors).toEqual([{ object_id: 'oid=1', error: expect.stringContaining('Refusing to overwrite') }])
})

it('post download: reports a failed media download and continues with the rest', async () => {
  spies.push(
    spyOn(LineClient.prototype, 'downloadPostMedia').mockImplementation(async (media) => {
      if (media.object_id === 'oid=1') throw new Error('HTTP 500')
      return { data: new TextEncoder().encode(media.object_id), contentType: 'image/jpeg' }
    }),
  )

  await postCommand.parseAsync(['node', 'post', 'download', 'chat-1', 'p1', '-o', outDir])

  expect(readdirSync(outDir)).toEqual(['002-oid_2.jpg'])
  expect(output().errors).toEqual([{ object_id: 'oid=1', error: 'HTTP 500' }])
})

it('post download: a rerun counts files already saved with the same bytes as saved', async () => {
  writeFileSync(join(outDir, '001-oid_1.jpg'), 'oid=1')

  await postCommand.parseAsync(['node', 'post', 'download', 'chat-1', 'p1', '-o', outDir])

  expect(readdirSync(outDir).sort()).toEqual(['001-oid_1.jpg', '002-oid_2.jpg'])
  expect(output().files.map((f: { object_id: string }) => f.object_id)).toEqual(['oid=1', 'oid=2'])
})

it('post download: saves video bytes with an mp4 extension', async () => {
  const bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])
  spies.push(
    spyOn(LineClient.prototype, 'getPost').mockResolvedValue({
      ...POST,
      media: [{ type: 'VIDEO', object_id: 'vid-1', service_name: 'privnote', obs_namespace: 'post' }],
    }),
    spyOn(LineClient.prototype, 'downloadPostMedia').mockResolvedValue({ data: bytes, contentType: 'video/mp4' }),
  )

  await postCommand.parseAsync(['node', 'post', 'download', 'chat-1', 'p1', '-o', outDir])

  expect(readdirSync(outDir)).toEqual(['001-vid-1.mp4'])
  expect(new Uint8Array(readFileSync(join(outDir, '001-vid-1.mp4')))).toEqual(bytes)
  expect(output().files[0]).toMatchObject({ object_id: 'vid-1', content_type: 'video/mp4', size: 8 })
})

it('extensionFor: maps known types and falls back to bin', () => {
  expect(extensionFor('image/jpeg')).toBe('jpg')
  expect(extensionFor('video/mp4; codecs=avc1')).toBe('mp4')
  expect(extensionFor('application/x-unknown')).toBe('bin')
})

it('extensionFor: falls back to the original file name extension', () => {
  expect(extensionFor('application/octet-stream', 'scan.HEIC')).toBe('heic')
  expect(extensionFor('video/mp4', 'recording.m4a')).toBe('m4a')
  expect(extensionFor('audio/mp4')).toBe('m4a')
  expect(extensionFor('application/pdf')).toBe('pdf')
})
