import { constants } from 'node:fs'
import { mkdir, open, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { toFile } from 'openai'
import { z } from 'zod'
import { createClients, modelId, UpstreamError, type Fetcher, type Providers } from './providers'

export const imageProviderIds = ['codex', 'gemini'] as const
export type ImageProvider = typeof imageProviderIds[number]
export type ImageType = 'image/png' | 'image/jpeg' | 'image/webp'

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex')
export const maxReferenceBytes = 8 * 1024 * 1024
const maxEncodedLength = 4 * Math.ceil(maxReferenceBytes / 3)
/** Largest accepted HTTP body: base64 references plus room for the JSON-RPC envelope and prompt. */
export const imageRequestLimit = maxEncodedLength + 512 * 1024
const imageTimeoutMs = 180_000

export const referenceImage = z.union([
  z.strictObject({ path: z.string().min(1).max(4096) }),
  z.strictObject({ mime_type: z.enum(['image/png', 'image/jpeg', 'image/webp']), data: z.string().min(1).max(maxEncodedLength) }),
])
export type ReferenceImage = z.infer<typeof referenceImage>
export type ImageRequest = { prompt: string; provider?: ImageProvider; model?: string; reference_images?: ReferenceImage[] }
export type ImageResult = { provider: ImageProvider; model: string; mimeType: ImageType; data: string; path?: string; saveError?: string }

export type ImageOptions = {
  workspace: string
  /** null disables `{ path }` references entirely. */
  roots: string[] | null
  imagesDir?: string
  models: Record<ImageProvider, { default?: string; allowed?: string[] }>
}

const list = (raw?: string) => raw?.trim() ? raw.split(',').map(v => v.trim()).filter(Boolean) : undefined

export function readImageOptions(env: Record<string, string | undefined>, transport: 'stdio' | 'http'): ImageOptions {
  const workspace = resolve(env.MODEL_MCP_WORKSPACE?.trim() || process.cwd())
  const mounted = list(env.MODEL_MCP_MOUNTED_ROOTS)?.map(p => resolve(workspace, p))
  const models = (name: string, fallback?: string) => {
    const configured = env[name + '_IMAGE_MODEL']?.trim() || fallback
    const allowed = list(env[name + '_IMAGE_MODELS'])
    for (const m of [configured, ...allowed ?? []]) if (m !== undefined && !modelId.safeParse(m).success)
      throw Error(name + '_IMAGE_MODEL(S) contains an invalid model ID')
    return { default: configured, allowed }
  }
  return {
    workspace,
    // A remote HTTP caller must not read arbitrary files on the MCP host: paths need an explicit allowlist.
    roots: mounted ?? (transport === 'stdio' ? [workspace] : null),
    imagesDir: env.MODEL_MCP_IMAGES_DIR?.trim() ? resolve(env.MODEL_MCP_IMAGES_DIR.trim())
      : transport === 'stdio' ? join(homedir(), '.local/share/unified-model-mcp/images') : undefined,
    models: { codex: models('CODEX', 'gpt-image-2'), gemini: models('GEMINI') },
  }
}

function imageType(bytes: Buffer): ImageType | undefined {
  if (bytes.subarray(0, 8).equals(pngSignature)) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
}

const inside = (root: string, path: string) => {
  const rel = relative(root, path)
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

async function readReferencePath(path: string, options: ImageOptions, remaining: number) {
  if (!options.roots) throw new UpstreamError('reference_path_not_allowed')
  const requested = resolve(options.workspace, path)
  const canonicalRoots = await Promise.all(options.roots.map(r => realpath(r).catch(() => undefined)))
  // Lexical check first so callers cannot probe whether files exist outside the roots.
  if (![...options.roots, ...canonicalRoots].some(r => r && inside(r, requested)))
    throw new UpstreamError('reference_path_not_allowed')
  let canonical: string
  try { canonical = await realpath(requested) }
  catch { throw new UpstreamError('reference_not_found') }
  if (!canonicalRoots.some(r => r && inside(r, canonical))) throw new UpstreamError('reference_path_not_allowed')
  let file
  try { file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch { throw new UpstreamError('reference_not_found') }
  try {
    const info = await file.stat()
    const current = await stat(canonical)
    if (!info.isFile() || current.ino !== info.ino || current.dev !== info.dev) throw new UpstreamError('reference_not_found')
    if (info.size > remaining) throw new UpstreamError('reference_too_large')
    const bytes = Buffer.alloc(info.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) throw new UpstreamError('reference_changed')
      offset += bytesRead
    }
    return bytes
  } finally {
    await file.close()
  }
}

export async function loadReferences(references: ReferenceImage[], options: ImageOptions) {
  let remaining = maxReferenceBytes
  const loaded: Array<{ bytes: Buffer; type: ImageType }> = []
  for (const input of references) {
    let bytes: Buffer
    if ('path' in input) bytes = await readReferencePath(input.path, options, remaining)
    else {
      if (input.data.length > 4 * Math.ceil(remaining / 3)) throw new UpstreamError('reference_too_large')
      bytes = Buffer.from(input.data, 'base64')
      if (bytes.length > remaining) throw new UpstreamError('reference_too_large')
      if (bytes.toString('base64') !== input.data) throw new UpstreamError('invalid_reference_image')
    }
    const type = imageType(bytes)
    if (!type) throw new UpstreamError('invalid_reference_image')
    if ('mime_type' in input && input.mime_type !== type) throw new UpstreamError('reference_mime_mismatch')
    loaded.push({ bytes, type })
    remaining -= bytes.length
  }
  return loaded
}

export function createImageService({ providers, options, fetcher }: { providers: Providers; options: ImageOptions; fetcher?: Fetcher }) {
  const sdk = createClients(providers, fetcher)
  return {
    async generate({ prompt, provider = 'codex', model, reference_images = [] }: ImageRequest, signal?: AbortSignal): Promise<ImageResult> {
      if (!(imageProviderIds as readonly string[]).includes(provider)) throw new UpstreamError('image_provider_unsupported')
      sdk.required(provider)
      const policy = options.models[provider]
      const selected = model ?? policy.default
      if (!selected) throw new UpstreamError('image_model_not_configured')
      if (!modelId.safeParse(selected).success) throw new UpstreamError('invalid_model')
      if (policy.allowed && !policy.allowed.includes(selected)) throw new UpstreamError('model_not_enabled')
      const references = await loadReferences(reference_images, options)
      const clients = sdk.clients(provider, imageTimeoutMs, signal)

      let bytes: Buffer | undefined
      if (provider === 'codex') {
        const openai = clients.codex()
        const response = references.length
          ? await openai.images.edit({ model: selected, prompt, n: 1, output_format: 'png',
            image: await Promise.all(references.map((r, i) =>
              toFile(r.bytes, `reference-${i + 1}.${r.type === 'image/jpeg' ? 'jpg' : r.type.slice(6)}`, { type: r.type }))) })
          // Like the legacy tool, prompt-only requests rely on the provider's default (PNG) format.
          : await openai.images.generate({ model: selected, prompt, n: 1 })
        const encoded = response.data?.[0]?.b64_json
        if (typeof encoded !== 'string') throw new UpstreamError('upstream_no_image')
        bytes = Buffer.from(encoded, 'base64')
        if (imageType(bytes) !== 'image/png') throw new UpstreamError('upstream_invalid_image')
      } else {
        const response = await clients.gemini().models.generateContent({ model: selected, contents: [{ role: 'user', parts: [
          ...references.map(r => ({ inlineData: { mimeType: r.type, data: r.bytes.toString('base64') } })),
          { text: prompt },
        ] }], config: { responseModalities: ['TEXT', 'IMAGE'] } })
        const parts = response.candidates?.[0]?.content?.parts ?? []
        const encoded = parts.find(p => p.inlineData?.mimeType?.startsWith('image/') && p.inlineData.data)?.inlineData?.data
        if (!encoded) throw new UpstreamError('upstream_no_image')
        bytes = Buffer.from(encoded, 'base64')
      }
      const mimeType = imageType(bytes)
      if (!mimeType) throw new UpstreamError('upstream_invalid_image')
      const result: ImageResult = { provider, model: selected, mimeType, data: bytes.toString('base64') }
      if (options.imagesDir) {
        try {
          await mkdir(options.imagesDir, { recursive: true, mode: 0o700 })
          const path = join(options.imagesDir, randomUUID() + '.' + (mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6)))
          await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
          result.path = path
        } catch {
          // The image was already generated (and billed); still return it inline.
          result.saveError = 'image_save_failed'
        }
      }
      return result
    },
  }
}
