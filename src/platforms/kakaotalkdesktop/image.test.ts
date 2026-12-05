import { describe, expect, it } from 'bun:test'

import {
  computeScale,
  crop,
  decodePng,
  fingerprint,
  fingerprintDistance,
  scaleScreenshot,
  toScreen,
  visualTokens,
} from './image'
import { solidPng } from './test-helpers'

describe('computeScale', () => {
  it('keeps small screens at 1', () => {
    expect(computeScale(1024, 768)).toBe(1)
  })

  it('caps the long edge', () => {
    const s = computeScale(1920, 1080)
    expect(Math.round(1920 * s)).toBeLessThanOrEqual(1280)
  })

  it('fits the visual-token budget even with a large long-edge cap', () => {
    const s = computeScale(3840, 2160, 2576)
    expect(visualTokens(Math.round(3840 * s), Math.round(2160 * s))).toBeLessThanOrEqual(4784)
  })
})

describe('scaleScreenshot / toScreen', () => {
  it('downscales a 1920x1080 frame and maps coordinates back', () => {
    const shot = scaleScreenshot(solidPng(1920, 1080))
    expect(shot.width).toBe(1280)
    expect(shot.height).toBe(720)
    expect(decodePng(shot.png).width).toBe(1280)
    expect(toScreen([640, 360], shot.scale, { width: 1920, height: 1080 })).toEqual([960, 540])
  })

  it('clamps coordinates to the screen', () => {
    expect(toScreen([5000, -3], 0.5, { width: 1920, height: 1080 })).toEqual([1919, 0])
  })
})

describe('crop', () => {
  it('crops and clamps a region', () => {
    const img = decodePng(solidPng(100, 50))
    const part = crop(img, 90, 40, 200, 80)
    expect([part.width, part.height]).toEqual([10, 10])
  })
})

describe('fingerprint', () => {
  it('is 0 for identical frames and large for different ones', () => {
    const a = fingerprint(decodePng(solidPng(320, 200, [255, 255, 255])))
    const b = fingerprint(decodePng(solidPng(320, 200, [255, 255, 255])))
    const c = fingerprint(decodePng(solidPng(320, 200, [0, 0, 0])))
    expect(fingerprintDistance(a, b)).toBe(0)
    expect(fingerprintDistance(a, c)).toBe(1)
  })
})
