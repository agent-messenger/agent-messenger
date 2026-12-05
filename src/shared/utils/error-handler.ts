import { error } from './stderr'

// Emit `{"error": message}` plus a machine-readable `code` when the error
// carries a string one (e.g. platform error classes), so callers can branch
// on the code instead of matching the English message. A numeric
// `serverStatus` (e.g. KakaoTalk's -950) is passed through the same way.
export function handleError(err: Error): void {
  const { code, serverStatus } = err as { code?: unknown; serverStatus?: unknown }
  const payload = {
    error: err.message,
    ...(typeof code === 'string' && code.length > 0 && { code }),
    ...(typeof serverStatus === 'number' && { serverStatus }),
  }
  error(JSON.stringify(payload))
  process.exit(1)
}
