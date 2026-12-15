import { randomUUID } from 'node:crypto'
import { maxReferenceBytes, type ImageType } from './image'
import { UpstreamError } from './providers'

type Image = { type: ImageType; bytes: Buffer }
const lifetime = 60 * 60 * 1000

/** One store per MCP service, shared by its authenticated callers. No file paths or URLs. */
export class ReviewImages {
  private entries = new Map<string, { image: Image; expires: number; timer: ReturnType<typeof setTimeout> }>()
  private size = 0

  put(image: Image, now = Date.now()) {
    if (this.entries.size >= 256 || this.size + image.bytes.length > 64 * 1024 ** 2)
      throw new UpstreamError('image_capacity_reached')
    const imageId = randomUUID()
    const expires = now + lifetime
    const timer = setTimeout(() => this.delete(imageId), lifetime)
    timer.unref()
    this.entries.set(imageId, { image, expires, timer })
    this.size += image.bytes.length
    return { imageId, expiresAt: new Date(expires).toISOString() }
  }

  resolve(refs: {imageId: string}[] = [], now = Date.now()) {
    let total = 0
    return refs.map(({ imageId }) => {
      const entry = this.entries.get(imageId)
      if (!entry || entry.expires <= now) {
        this.delete(imageId)
        throw new UpstreamError('image_not_found')
      }
      total += entry.image.bytes.length
      if (total > maxReferenceBytes) throw new UpstreamError('reference_too_large')
      return entry.image
    })
  }

  delete(imageId: string) {
    const entry = this.entries.get(imageId)
    if (!entry) return false
    clearTimeout(entry.timer)
    this.size -= entry.image.bytes.length
    return this.entries.delete(imageId)
  }

  clear() {
    for (const id of this.entries.keys()) this.delete(id)
  }
}
