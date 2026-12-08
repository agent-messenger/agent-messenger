import { Command } from 'commander'

import { handleError } from '@/shared/utils/error-handler'
import { formatOutput } from '@/shared/utils/output'

import { LineClient } from '../client'
import { parseCount } from './count-option'
import { downloadAll } from './media-files'

async function listAction(chatId: string, options: { count: number; pretty?: boolean }): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const posts = await client.getPosts(chatId, { count: options.count })
    console.log(formatOutput(posts, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

async function getAction(chatId: string, postId: string, options: { pretty?: boolean }): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const post = await client.getPost(chatId, postId)
    console.log(formatOutput(post, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

async function downloadAction(
  chatId: string,
  postId: string,
  options: { output?: string; pretty?: boolean },
): Promise<void> {
  let client: LineClient | undefined
  try {
    client = await new LineClient().login()
    const post = await client.getPost(chatId, postId)
    const outputDir = options.output ?? `line-post-${postId}`
    const { files, errors } = await downloadAll(outputDir, post.media, client.downloadPostMedia.bind(client))
    console.log(formatOutput({ post_id: post.post_id, chat_id: chatId, files, errors }, options.pretty))
  } catch (error) {
    handleError(error as Error)
  } finally {
    client?.close()
  }
}

export const postCommand = new Command('post')
  .description('LINE note (post) commands for group and room chats')
  .addCommand(
    new Command('list')
      .description('List notes posted in a chat')
      .argument('<chat-id>', 'Chat room MID')
      .option('-n, --count <number>', 'Number of notes to fetch', parseCount, 20)
      .option('--pretty', 'Pretty print JSON output')
      .action(listAction),
  )
  .addCommand(
    new Command('get')
      .description('Get one note with its full text and media list')
      .argument('<chat-id>', 'Chat room MID')
      .argument('<post-id>', 'Post ID (from post list)')
      .option('--pretty', 'Pretty print JSON output')
      .action(getAction),
  )
  .addCommand(
    new Command('download')
      .description("Download a note's photos and videos")
      .argument('<chat-id>', 'Chat room MID')
      .argument('<post-id>', 'Post ID')
      .option('-o, --output <dir>', 'Output directory (default: ./line-post-<post-id>)')
      .option('--pretty', 'Pretty print JSON output')
      .action(downloadAction),
  )
