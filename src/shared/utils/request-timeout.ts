/** Upper bound for a JSON API call, covering connect, headers and body read. */
export const REQUEST_TIMEOUT_MS = 30_000

/** Upper bound for a file upload or download, which can legitimately take longer. */
export const TRANSFER_TIMEOUT_MS = 300_000
