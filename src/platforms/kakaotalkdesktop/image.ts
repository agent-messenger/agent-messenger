import { PNG } from 'pngjs'

/**
 * Screenshot handling for the computer-use loop.
 *
 * The `computer_toolset_20260801` toolset does not downscale images: an oversized
 * screenshot is a validation error, so we resize before returning it, and every
 * coordinate the model sends back is in the pixel space of the image we returned.
 * We keep the scale factor and map coordinates back to the real screen.
 */

/** Long-edge cap. Smaller than the toolset maximum on purpose: fewer image tokens per step. */
export const DEFAULT_MAX_LONG_EDGE = 1280
/** Visual-token cap (`ceil(w/28) * ceil(h/28)`) for toolset models. */
export const MAX_VISUAL_TOKENS = 4784

export interface RgbaImage {
  width: number
  height: number
  /** RGBA, 4 bytes per pixel, row-major. */
  data: Uint8Array
}

export interface ScaledScreenshot {
  png: Buffer
  /** Model pixels per screen pixel (<= 1). */
  scale: number
  screenWidth: number
  screenHeight: number
  width: number
  height: number
}

export function visualTokens(width: number, height: number): number {
  return Math.ceil(width / 28) * Math.ceil(height / 28)
}

/** Largest scale <= 1 that fits both the long-edge cap and the visual-token cap. */
export function computeScale(width: number, height: number, maxLongEdge = DEFAULT_MAX_LONG_EDGE): number {
  let scale = Math.min(1, maxLongEdge / Math.max(width, height))
  // Shrink until the token estimate fits; ceil() makes this non-linear, so iterate.
  while (visualTokens(Math.round(width * scale), Math.round(height * scale)) > MAX_VISUAL_TOKENS) {
    scale *= 0.97
  }
  return scale
}

export function decodePng(buf: Buffer): RgbaImage {
  const png = PNG.sync.read(buf)
  return { width: png.width, height: png.height, data: new Uint8Array(png.data) }
}

export function encodePng(img: RgbaImage): Buffer {
  const png = new PNG({ width: img.width, height: img.height })
  png.data = Buffer.from(img.data)
  return PNG.sync.write(png)
}

/** Area-average downscale. Good enough for UI text at the ratios we use (>= ~0.5). */
export function resize(img: RgbaImage, width: number, height: number): RgbaImage {
  if (width === img.width && height === img.height) return img
  const out = new Uint8Array(width * height * 4)
  const sx = img.width / width
  const sy = img.height / height
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * sy)
    const y1 = Math.max(y0 + 1, Math.min(img.height, Math.floor((y + 1) * sy)))
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * sx)
      const x1 = Math.max(x0 + 1, Math.min(img.width, Math.floor((x + 1) * sx)))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * img.width + x0) * 4
        for (let xx = x0; xx < x1; xx++) {
          r += img.data[i]!
          g += img.data[i + 1]!
          b += img.data[i + 2]!
          a += img.data[i + 3]!
          i += 4
        }
      }
      const n = (y1 - y0) * (x1 - x0)
      const o = (y * width + x) * 4
      out[o] = r / n
      out[o + 1] = g / n
      out[o + 2] = b / n
      out[o + 3] = a / n
    }
  }
  return { width, height, data: out }
}

export function crop(img: RgbaImage, x0: number, y0: number, x1: number, y1: number): RgbaImage {
  const left = Math.max(0, Math.min(img.width - 1, Math.floor(Math.min(x0, x1))))
  const top = Math.max(0, Math.min(img.height - 1, Math.floor(Math.min(y0, y1))))
  const right = Math.max(left + 1, Math.min(img.width, Math.ceil(Math.max(x0, x1))))
  const bottom = Math.max(top + 1, Math.min(img.height, Math.ceil(Math.max(y0, y1))))
  const width = right - left
  const height = bottom - top
  const out = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const src = ((top + y) * img.width + left) * 4
    out.set(img.data.subarray(src, src + width * 4), y * width * 4)
  }
  return { width, height, data: out }
}

export function scaleScreenshot(screenPng: Buffer, maxLongEdge = DEFAULT_MAX_LONG_EDGE): ScaledScreenshot {
  const img = decodePng(screenPng)
  const scale = computeScale(img.width, img.height, maxLongEdge)
  const width = Math.max(1, Math.round(img.width * scale))
  const height = Math.max(1, Math.round(img.height * scale))
  const png = scale === 1 ? screenPng : encodePng(resize(img, width, height))
  return { png, scale, screenWidth: img.width, screenHeight: img.height, width, height }
}

/** Map a model coordinate (in the returned screenshot's pixels) back to the real screen. */
export function toScreen(
  point: readonly [number, number],
  scale: number,
  screen: { width: number; height: number },
): [number, number] {
  const x = Math.round(point[0] / scale)
  const y = Math.round(point[1] / scale)
  return [Math.max(0, Math.min(screen.width - 1, x)), Math.max(0, Math.min(screen.height - 1, y))]
}

/**
 * Tiny grayscale fingerprint used by the watcher to decide whether the screen
 * changed enough to be worth a model call. No model, no tokens.
 */
export function fingerprint(img: RgbaImage, width = 48, height = 32): Uint8Array {
  const small = resize(img, width, height)
  const out = new Uint8Array(width * height)
  for (let i = 0; i < out.length; i++) {
    const o = i * 4
    out[i] = Math.round(0.299 * small.data[o]! + 0.587 * small.data[o + 1]! + 0.114 * small.data[o + 2]!)
  }
  return out
}

/** Fraction (0..1) of fingerprint cells whose brightness moved by more than `threshold`. */
export function fingerprintDistance(a: Uint8Array, b: Uint8Array, threshold = 12): number {
  if (a.length !== b.length) return 1
  let changed = 0
  for (let i = 0; i < a.length; i++) {
    if (Math.abs(a[i]! - b[i]!) > threshold) changed++
  }
  return changed / a.length
}
