import { type Socket, connect as netConnect } from 'node:net'
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls'

import { debug } from '@/shared/utils/stderr'

import { LocoCrypto } from './crypto'
import { decodePacket, encodePacket } from './packet'
import type { LocoPacket } from './types'

const DEFAULT_SEND_TIMEOUT_MS = 15_000

// `written` is true when the packet reached the socket before the response timed out,
// so the server may have acted on it.
export class LocoPacketTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly written: boolean,
  ) {
    super(`LOCO packet timeout: ${method} (${DEFAULT_SEND_TIMEOUT_MS}ms)`)
    this.name = 'LocoPacketTimeoutError'
  }
}

// Raised before anything is written, so the request cannot have been delivered.
export class LocoNotConnectedError extends Error {
  constructor() {
    super('Not connected')
    this.name = 'LocoNotConnectedError'
  }
}

export class LocoConnection {
  private socket: Socket | null = null
  private crypto: LocoCrypto | null = null
  private buffer = Buffer.alloc(0)
  private decryptedBuffer = Buffer.alloc(0)
  private packetIdCounter = 0
  private pendingResolvers = new Map<
    number,
    { resolve: (packet: LocoPacket) => void; timer: ReturnType<typeof setTimeout> }
  >()
  private timedOutIds = new Set<number>()
  private pushHandler: ((packet: LocoPacket) => void) | null = null
  private closeHandler: (() => void) | null = null

  async connectTls(host: string, port: number, options: ConnectionOptions = {}): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      // A supplied servername is the TLS service identity for both SNI and
      // certificate hostname verification. Tablet endpoints are verified as
      // kakao.com, not as the booking server's routing host/IP.
      const socket = tlsConnect({ ...options, host, port, rejectUnauthorized: true }, () => resolve())
      this.socket = socket
      socket.on('error', reject)
      socket.on('data', (data: Buffer) => this.onData(data))
      socket.on('close', () => this.handleClose())
    })
  }

  async connectSecure(host: string, port: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const socket = netConnect({ host, port }, () => resolve())
      this.socket = socket
      socket.on('error', reject)
      socket.on('data', (data: Buffer) => this.onData(data))
      socket.on('close', () => this.handleClose())
    })
    await this.performHandshake()
  }

  private async performHandshake(): Promise<void> {
    this.crypto = new LocoCrypto()
    const handshakePacket = this.crypto.buildHandshakePacket()
    await this.write(handshakePacket)
  }

  // Writes raw bytes onto the LOCO stream after applying the same AES-128-GCM
  // framing as encrypted packets — used by the media-upload POST step where
  // the protocol expects the file payload to follow the POST request inside
  // the same encrypted channel (chunked into N frames automatically by the
  // crypto layer's 4-byte-size + nonce + ciphertext + tag wrapping).
  async writeRaw(data: Buffer): Promise<void> {
    if (!this.crypto) throw new Error('crypto not initialised')
    const encrypted = this.crypto.encrypt(data)
    await this.write(encrypted)
  }

  async sendPacket(method: string, body: Record<string, unknown> = {}): Promise<LocoPacket> {
    const packetId = ++this.packetIdCounter
    const packet: LocoPacket = {
      packetId,
      statusCode: 0,
      method,
      bodyType: 0,
      body,
    }

    const raw = encodePacket(packet)
    const data = this.crypto ? this.crypto.encrypt(raw) : raw

    return new Promise((resolve, reject) => {
      let written = false
      let entry: {
        resolve: (packet: LocoPacket) => void
        timer: ReturnType<typeof setTimeout>
      }
      const timer = setTimeout(() => {
        if (this.pendingResolvers.get(packetId) !== entry) return
        this.pendingResolvers.delete(packetId)
        this.timedOutIds.add(packetId)
        reject(new LocoPacketTimeoutError(method, written))
      }, DEFAULT_SEND_TIMEOUT_MS)
      entry = { resolve, timer }
      this.pendingResolvers.set(packetId, entry)

      void this.write(data).then(
        () => {
          written = true
        },
        (error: unknown) => {
          if (this.pendingResolvers.get(packetId) !== entry) return
          clearTimeout(entry.timer)
          this.pendingResolvers.delete(packetId)
          this.timedOutIds.add(packetId)
          reject(error)
        },
      )
    })
  }

  onPush(handler: (packet: LocoPacket) => void): void {
    this.pushHandler = handler
  }

  onClose(handler: () => void): void {
    this.closeHandler = handler
  }

  close(): void {
    this.socket?.destroy()
    this.socket = null
    this.timedOutIds.clear()
  }

  private write(data: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.socket) {
        reject(new Error('Socket not connected'))
        return
      }
      this.socket.write(data, (err) => (err ? reject(err) : resolve()))
    })
  }

  private onData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    this.processBuffer()
  }

  private processBuffer(): void {
    while (this.buffer.length > 0) {
      if (this.crypto) {
        // Decrypt each frame and accumulate into decryptedBuffer.
        // A single LOCO packet may span multiple encrypted frames.
        if (this.buffer.length < 4) return
        const frameSize = this.buffer.readUInt32LE(0)
        if (this.buffer.length < 4 + frameSize) return

        const encryptedBody = this.buffer.subarray(4, 4 + frameSize)
        this.buffer = this.buffer.subarray(4 + frameSize)

        let decrypted: Buffer
        try {
          decrypted = this.crypto.decrypt(encryptedBody)
        } catch (err) {
          debug(`[loco] decrypt failed: ${(err as Error).message}`)
          continue
        }

        this.decryptedBuffer = Buffer.concat([this.decryptedBuffer, decrypted])

        let result = decodePacket(this.decryptedBuffer)
        while (result) {
          this.decryptedBuffer = this.decryptedBuffer.subarray(result.bytesConsumed)
          this.dispatchPacket(result.packet)
          result = decodePacket(this.decryptedBuffer)
        }
      } else {
        const result = decodePacket(this.buffer)
        if (!result) return
        this.buffer = this.buffer.subarray(result.bytesConsumed)
        this.dispatchPacket(result.packet)
      }
    }
  }

  private dispatchPacket(packet: LocoPacket): void {
    if (this.timedOutIds.delete(packet.packetId)) return

    const entry = this.pendingResolvers.get(packet.packetId)
    if (entry) {
      clearTimeout(entry.timer)
      this.pendingResolvers.delete(packet.packetId)
      entry.resolve(packet)
    } else {
      this.pushHandler?.(packet)
    }
  }

  private handleClose(): void {
    for (const entry of this.pendingResolvers.values()) {
      clearTimeout(entry.timer)
      entry.resolve({ packetId: 0, statusCode: -1, method: '', bodyType: 0, body: { error: 'connection closed' } })
    }
    this.pendingResolvers.clear()
    this.closeHandler?.()
  }
}
