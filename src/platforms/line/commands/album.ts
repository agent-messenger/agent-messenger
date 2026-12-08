import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'

import { LineClient } from '../client'
import { LineError, type LineAlbumPhoto, type LineDownloadedFile } from '../types'
import { saveMediaFile } from './media-files'

// The v3 photos endpoint is read in one request and its continuation contract is
// unverified for large albums, so cross-check against the album's photo_count and
// fail loudly instead of passing off a partial list as the whole album.
async function getAllAlbumPhotos(client: LineClient, chatId: string, albumId: string): Promise<LineAlbumPhoto[]> {
  const [albums, photos] = await Promise.all([client.getAlbums(chatId), client.getAlbumPhotos(chatId, albumId)])
  const expected = albums.find((album) => album.album_id === albumId)?.photo_count
  if (expected === undefined) {
    throw new LineError(
      'album_unverified',
      `Album ${albumId} has no photo count in the album list, so the listing cannot be verified as complete`,
    )
  }
  if (photos.length < expected) {
    throw new LineError(
      'album_incomplete',
      `Album ${albumId} returned ${photos.length} of ${expected} photos; the listing is incomplete`,
    )
  }
  return photos
}

async function listAction(chatId: string, options: { pretty?: boolean }): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const albums = await client.getAlbums(chatId)
    console.log(formatOutput(albums, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

async function photosAction(chatId: string, albumId: string, options: { pretty?: boolean }): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const photos = await getAllAlbumPhotos(client, chatId, albumId)
    console.log(formatOutput(photos, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

async function downloadAction(
  chatId: string,
  albumId: string,
  options: { output?: string; pretty?: boolean },
): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const photos = await getAllAlbumPhotos(client, chatId, albumId)
    const outputDir = options.output ?? `line-album-${albumId}`
    const files: LineDownloadedFile[] = []
    for (const [index, photo] of photos.entries()) {
      const file = await client.downloadAlbumPhoto(chatId, albumId, photo.object_id)
      files.push(saveMediaFile(outputDir, index, photo.object_id, file))
    }
    console.log(formatOutput({ album_id: albumId, chat_id: chatId, files }, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

export const albumCommand = new Command('album')
  .description('LINE album commands for group and room chats')
  .addCommand(
    new Command('list')
      .description('List albums in a chat')
      .argument('<chat-id>', 'Chat room MID')
      .option('--pretty', 'Pretty print JSON output')
      .action(listAction),
  )
  .addCommand(
    new Command('photos')
      .description('List photos in an album')
      .argument('<chat-id>', 'Chat room MID')
      .argument('<album-id>', 'Album ID (from album list)')
      .option('--pretty', 'Pretty print JSON output')
      .action(photosAction),
  )
  .addCommand(
    new Command('download')
      .description('Download all photos of an album')
      .argument('<chat-id>', 'Chat room MID')
      .argument('<album-id>', 'Album ID')
      .option('-o, --output <dir>', 'Output directory (default: ./line-album-<album-id>)')
      .option('--pretty', 'Pretty print JSON output')
      .action(downloadAction),
  )
