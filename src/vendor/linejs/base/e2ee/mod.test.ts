import { Buffer } from 'node:buffer'

import { describe, expect, it } from 'bun:test'

import { E2EE } from './mod.js'

const SELF = 'u-self'
const PEER = 'u-peer'
const SENDER_KEY_ID = 7
const RECEIVER_KEY_ID = 9

function e2eeWithKeyLookups() {
  const lookups: Array<[string, number]> = []
  const e2ee = new E2EE({ profile: { mid: SELF }, log: () => {} } as never)
  Object.assign(e2ee, {
    getE2EESelfKeyData: async () => ({ privKey: 'cHJpdg==', pubKey: 'cHVi' }),
    getE2EELocalPublicKey: async (mid: string, keyId: number) => {
      lookups.push([mid, keyId])
      return Buffer.from(`pub-${mid}`)
    },
    decryptE2EEMessageV2: () => ({ keyMaterial: 'key-material', fileName: 'photo.jpg' }),
  })
  return { e2ee, lookups }
}

function imageMessage(from: string, to: string) {
  return {
    from,
    to,
    toType: 'USER',
    contentType: 'IMAGE',
    contentMetadata: { e2eeVersion: '2' },
    chunks: [
      Buffer.from('salt'),
      Buffer.from('payload'),
      Buffer.from('sign'),
      Buffer.from([0, 0, 0, SENDER_KEY_ID]),
      Buffer.from([0, 0, 0, RECEIVER_KEY_ID]),
    ],
  }
}

describe('E2EE.decryptE2EEDataMessage', () => {
  it("uses the remote sender's key for an incoming 1:1 attachment", async () => {
    const { e2ee, lookups } = e2eeWithKeyLookups()

    await e2ee.decryptE2EEDataMessage(imageMessage(PEER, SELF) as never)

    expect(lookups).toEqual([[PEER, SENDER_KEY_ID]])
  })

  it("uses the recipient's key for an outgoing 1:1 attachment", async () => {
    const { e2ee, lookups } = e2eeWithKeyLookups()

    await e2ee.decryptE2EEDataMessage(imageMessage(SELF, PEER) as never)

    expect(lookups).toEqual([[PEER, RECEIVER_KEY_ID]])
  })
})
