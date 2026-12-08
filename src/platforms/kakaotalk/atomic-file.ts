import { randomUUID } from 'node:crypto'
import { open, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

// Thrown when `path` already holds the new content but a step after the rename failed.
export class WriteCommittedError extends Error {
  constructor(cause: unknown) {
    super(`saved, but a step after the save failed: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    })
    this.name = 'WriteCommittedError'
  }
}

// Writes `content` to a 0600 temp file next to `path` and renames it over `path`
// only after the whole write has reached disk, so any error other than
// WriteCommittedError leaves the previous file untouched.
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmpPath = `${path}.${randomUUID()}.tmp`

  try {
    const file = await open(tmpPath, 'wx', 0o600)
    try {
      await file.writeFile(content)
      await file.sync()
    } finally {
      await file.close()
    }
    await rename(tmpPath, path)
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => {})
    throw error
  }

  try {
    await syncDirectory(dirname(path))
  } catch (error) {
    throw new WriteCommittedError(error)
  }
}

export async function syncDirectory(dir: string): Promise<void> {
  // Windows cannot open a directory handle to fsync it
  if (process.platform === 'win32') return

  const handle = await open(dir, 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}
