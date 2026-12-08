import { createHash, timingSafeEqual } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z } from 'zod'
import { createGateway, modelId, providerIds, publicError, readProviders, UpstreamError,
  type Answer, type Fetcher, type Generation, type Providers } from './providers'

const tokenFormat = /^[A-Za-z0-9._~-]{32,256}$/
const retentionMs = 60 * 60 * 1000
const results = (data: Record<string, unknown>, isError = false) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data) }],
  structuredContent: data, ...(isError ? { isError: true } : {}),
})
type Snapshot = { jobId: string; provider: Generation['provider']; model: string } &
  ({ state: 'running' } | { state: 'completed'; result: Answer } |
   { state: 'failed'; error: ReturnType<typeof publicError> })

export function startUnifiedServer({ port, token, providers, hostname = '127.0.0.1', fetcher }: {
  port: number; token: string; providers: Providers; hostname?: string; fetcher?: Fetcher
}) {
  if (!tokenFormat.test(token)) throw Error('MODEL_MCP_TOKEN must be at least 32 URL-safe characters')
  const auth = Buffer.from('Bearer ' + token)
  const gateway = createGateway(providers, fetcher)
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

  return Bun.serve({
    hostname, port, idleTimeout: 100, maxRequestBodySize: 2 * 1024 * 1024,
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
      }, async ({ jobId, waitMs }) => {
        try { return results(await get(jobId, waitMs, req.signal)) }
        catch (e) { return fail(e) }
      })
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true })
      await mcp.connect(transport)
      try { return await transport.handleRequest(req) }
      finally { await mcp.close() }
    },
  })
}

if (import.meta.main) {
  const port = Number(process.env.MODEL_MCP_PORT ?? '8876')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid MODEL_MCP_PORT')
  const server = startUnifiedServer({ port, token: process.env.MODEL_MCP_TOKEN ?? '',
    providers: readProviders(process.env), hostname: process.env.MODEL_MCP_HOST ?? '127.0.0.1' })
  console.log('Unified Model MCP listening on port ' + server.port)
}
