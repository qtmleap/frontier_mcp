import { createHash, timingSafeEqual } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { createGateway, modelId, providerIds, publicError, readProviders, UpstreamError,
  type Answer, type Fetcher, type Generation, type Providers } from './providers'
import { createImageService, imageProviderIds, imageRequestLimit, readImageOptions, referenceImage,
  type ImageOptions } from './image'

const tokenFormat = /^[A-Za-z0-9._~-]{32,256}$/
const retentionMs = 60 * 60 * 1000
const normalBodyLimit = 2 * 1024 * 1024
const results = (data: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data, ...(isError ? { isError: true } : {}),
})
type Snapshot = { jobId: string; provider: Generation['provider']; model: string } &
  ({ state: 'running' } | { state: 'completed'; result: Answer } |
   { state: 'failed'; error: ReturnType<typeof publicError> })

/** Shared state (jobs, gateway) and tool registration for both the HTTP and stdio transports. */
function createUnifiedCore({ providers, fetcher, imageOptions }: {
  providers: Providers; fetcher?: Fetcher; imageOptions: ImageOptions
}) {
  const gateway = createGateway(providers, fetcher)
  const images = createImageService({ providers, options: imageOptions, fetcher })
  const jobs = new Map<string, { hash: string; snapshot: Snapshot; done: Promise<void>; expires: number }>()
  let active = 0
  const sweep = () => {
    for (const [id, job] of jobs) if (Date.now() >= job.expires) jobs.delete(id)
  }
  function start(requestId: string, generation: Generation): Snapshot {
    sweep()
    const hash = createHash('sha256').update(JSON.stringify(generation)).digest('hex')
    const existing = jobs.get(requestId)
    if (existing) {
      if (existing.hash !== hash) throw new UpstreamError('request_id_conflict')
      return existing.snapshot
    }
    if (!providers[generation.provider]) throw new UpstreamError('provider_disabled')
    if (providers[generation.provider]?.models?.includes(generation.model) === false) throw new UpstreamError('model_not_enabled')
    if (active >= 8 || jobs.size >= 256) throw new UpstreamError('job_capacity_reached')
    const identity = { jobId: requestId, provider: generation.provider, model: generation.model }
    const job = { hash, snapshot: { ...identity, state: 'running' } as Snapshot,
      done: Promise.resolve(), expires: Infinity }
    jobs.set(requestId, job)
    active++
    job.done = gateway.generate(generation).then(
      (result) => { job.snapshot = { ...identity, state: 'completed', result } },
      (error: unknown) => { job.snapshot = { ...identity, state: 'failed', error: publicError(error) } },
    ).finally(() => {
      active--
      job.expires = Date.now() + retentionMs
    })
    return job.snapshot
  }
  async function get(jobId: string, waitMs: number, signal: AbortSignal) {
    sweep()
    const job = jobs.get(jobId)
    if (!job) throw new UpstreamError('job_not_found')
    if (job.snapshot.state !== 'running' || !waitMs || signal.aborted) return job.snapshot
    let timer: ReturnType<typeof setTimeout>
    let stop!: () => void
    try {
      await Promise.race([job.done, new Promise<void>((resolve) => {
        stop = resolve
        timer = setTimeout(resolve, waitMs)
        signal.addEventListener('abort', stop, { once: true })
      })])
    } finally {
      clearTimeout(timer!)
      signal.removeEventListener('abort', stop)
    }
    return job.snapshot
  }

  /** `signalFor` adds the transport's disconnect signal (HTTP request) to the MCP request signal. */
  function createMcp(signalFor: (extra: { signal: AbortSignal }) => AbortSignal) {
    const mcp = new McpServer({ name: 'unified-model-mcp', version: '0.1.0' })
    const fail = (err: unknown) => results({ error: publicError(err) }, true)
    mcp.registerTool('model_list', {
      description: 'List enabled providers and their official model IDs. A configured allowlist is returned without querying the provider.',
    }, async () => results(await gateway.models()))
    mcp.registerTool('model_start', {
      description: 'Start a text generation job using the selected provider and exact model ID. Reuse the requestId with identical inputs to recover from a lost response. Never substitutes a different provider or model.',
      inputSchema: { requestId: z.uuid(), provider: z.enum(providerIds), model: modelId,
        prompt: z.string().max(500_000).refine(v => !!v.trim(), 'Prompt cannot be blank'),
        instructions: z.string().max(50_000).optional(),
        maxOutputTokens: z.number().int().min(16).max(32768).default(4096) },
    }, ({ requestId, provider, model, prompt, instructions, maxOutputTokens }) => {
      try { return results(start(requestId, { provider, model, prompt, instructions, maxOutputTokens })) }
      catch (e) { return fail(e) }
    })
    mcp.registerTool('model_get', {
      description: 'Read a job without re-running it. waitMs optionally waits briefly for completion. Jobs are kept for one hour after completion in server memory.',
      inputSchema: { jobId: z.uuid(), waitMs: z.number().int().min(0).max(20_000).default(0) },
    }, async ({ jobId, waitMs }, extra) => {
      try { return results(await get(jobId, waitMs, signalFor(extra))) }
      catch (e) { return fail(e) }
    })
    mcp.registerTool('generate_image', {
      description: 'Generate an image, optionally guided by ordered reference images, and return it inline as MCP image content. ' +
        'provider defaults to codex (OpenAI Images API, PNG); gemini uses the configured Gemini image model. ' +
        'structuredContent.path is set only when the server saves images on its own host; it is not a path on the caller\'s machine.',
      inputSchema: {
        prompt: z.string().trim().min(1).max(32000),
        provider: z.enum(imageProviderIds).optional().describe('codex (default, OpenAI) or gemini. Never falls back to another provider.'),
        model: modelId.optional().describe('Image model ID. Defaults to the server-configured image model for the provider.'),
        reference_images: z.array(referenceImage).max(16).optional().describe(
          'Up to 16 PNG, JPEG or WebP images, 8 MiB total. Prefer mime_type plus raw padded base64 data, which works from any machine. ' +
          '{ path } reads a file on the MCP server host and is only accepted inside the server\'s configured roots. Order is preserved.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    }, async (args, extra) => {
      try {
        const { data, ...meta } = await images.generate(args, signalFor(extra))
        return { content: [{ type: 'image' as const, data, mimeType: meta.mimeType },
          { type: 'text' as const, text: JSON.stringify(meta) }], structuredContent: meta }
      } catch (e) { return fail(e) }
    })
    return mcp
  }
  return { createMcp }
}

/** True for a single JSON-RPC tools/call of generate_image that carries reference images. */
const isImageUpload = (body: unknown) => {
  const msg = body as { method?: unknown; params?: { name?: unknown; arguments?: { reference_images?: unknown } } } | null
  return !!msg && !Array.isArray(msg) && msg.method === 'tools/call' && msg.params?.name === 'generate_image' &&
    Array.isArray(msg.params.arguments?.reference_images) && msg.params.arguments.reference_images.length > 0
}

export function startUnifiedServer({ port, token, providers, hostname = '127.0.0.1', fetcher,
  imageOptions = readImageOptions({}, 'http') }: {
  port: number; token: string; providers: Providers; hostname?: string; fetcher?: Fetcher; imageOptions?: ImageOptions
}) {
  if (!tokenFormat.test(token)) throw Error('MODEL_MCP_TOKEN must be at least 32 URL-safe characters')
  const auth = Buffer.from('Bearer ' + token)
  const core = createUnifiedCore({ providers, fetcher, imageOptions })
  return Bun.serve({
    // Image calls are synchronous and may take up to the 180 s upstream deadline.
    hostname, port, idleTimeout: 240, maxRequestBodySize: imageRequestLimit,
    async fetch(req) {
      // This service is for native MCP clients, not cross-origin browser calls.
      if (req.headers.has('origin')) return new Response(null, { status: 403 })
      const path = new URL(req.url).pathname
      if (path === '/health' && req.method === 'GET') return Response.json({ ok: true })
      if (path !== '/mcp') return new Response(null, { status: 404 })
      const header = Buffer.from(req.headers.get('authorization') ?? '')
      if (header.length !== auth.length || !timingSafeEqual(header, auth))
        return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } })
      if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } })

      // Only generate_image calls with reference images may exceed the normal body limit.
      let parsedBody: unknown
      const length = Number(req.headers.get('content-length') ?? NaN)
      if (!(length <= normalBodyLimit)) {
        const text = await req.text()
        if (Buffer.byteLength(text) > normalBodyLimit) {
          try { parsedBody = JSON.parse(text) } catch { parsedBody = undefined }
          if (!isImageUpload(parsedBody)) return new Response(null, { status: 413 })
        } else {
          try { parsedBody = JSON.parse(text) } catch {
            return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 })
          }
        }
      }
      const mcp = core.createMcp(extra => AbortSignal.any([req.signal, extra.signal]))
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await mcp.connect(transport)
      try { return await transport.handleRequest(req, parsedBody === undefined ? undefined : { parsedBody }) }
      finally { await mcp.close() }
    },
  })
}

/** Local stdio transport: the parent process is the only client, so no bearer token is used. */
export async function startStdioServer({ providers, fetcher, imageOptions }: {
  providers: Providers; fetcher?: Fetcher; imageOptions: ImageOptions
}) {
  const mcp = createUnifiedCore({ providers, fetcher, imageOptions }).createMcp(extra => extra.signal)
  await mcp.connect(new StdioServerTransport())
  return mcp
}

if (import.meta.main) {
  const argv = process.argv.slice(2)
  const transport = argv.length === 0 ? 'http' : argv.length === 2 && argv[0] === '--transport' ? argv[1] : undefined
  if (transport !== 'http' && transport !== 'stdio') {
    console.error('Usage: bun server.ts [--transport http|stdio]')
    process.exit(2)
  }
  const providers = readProviders(process.env)
  const imageOptions = readImageOptions(process.env, transport)
  if (transport === 'stdio') {
    await startStdioServer({ providers, imageOptions })
  } else {
    const port = Number(process.env.MODEL_MCP_PORT ?? '8876')
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid MODEL_MCP_PORT')
    const server = startUnifiedServer({ port, token: process.env.MODEL_MCP_TOKEN ?? '', providers, imageOptions,
      hostname: process.env.MODEL_MCP_HOST ?? '127.0.0.1' })
    console.log('Unified Model MCP listening on port ' + server.port)
  }
}
