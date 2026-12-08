import { expect, test } from 'bun:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createGateway, readProviders, publicError } from './providers'
import { startUnifiedServer } from './server'

const response = (text = 'ok') => Response.json({
  model: 'gpt-6.2-sol', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
})
const urlOf = (url: RequestInfo | URL) => url instanceof Request ? url.url : String(url)

test('official SDKs use independent URLs and exact model IDs without fallback', async () => {
  const config = readProviders({ CLAUDE_ENABLED: 'true', ANTHROPIC_API_KEY: 'anthropic-test',
    CODEX_ENABLED: 'true', OPENAI_API_KEY: 'openai-test', CODEX_BASE_URL: 'https://gateway.example/team/v1',
    GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'google-test', GEMINI_BASE_URL: 'https://google.example/relay' })
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
  const g = createGateway(config, async (url, opts) => {
    const target = urlOf(url)
    calls.push({ url: target, headers: new Headers(opts?.headers), body: JSON.parse(String(opts?.body)) })
    expect(opts?.redirect).toBe('error')
    if (target.includes('gateway.example')) return Response.json({ error: { message: 'private-body' } }, { status: 402 })
    if (target.includes('google.example')) return Response.json({ modelVersion: 'gemini-4-carbon',
      candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text: 'google ok' }] } }] })
    return Response.json({ model: 'claude-opus-5-5', content: [{ type: 'text', text: 'claude ok' }] })
  })
  const base = { prompt: 'hello', maxOutputTokens: 50 }
  expect(await g.generate({ ...base, provider: 'claude', model: 'claude-opus-5-5' }))
    .toMatchObject({ text: 'claude ok', reportedModel: 'claude-opus-5-5' })
  const error = await g.generate({ ...base, provider: 'codex', model: 'gpt-6.2-sol' }).catch(publicError)
  expect(error).toEqual({ code: 'upstream_http_error', status: 402 })
  expect(await g.generate({ ...base, provider: 'gemini', model: 'gemini-4-carbon' }))
    .toMatchObject({ text: 'google ok', reportedModel: 'gemini-4-carbon' })
  expect(calls.map(x => x.url)).toEqual([
    'https://api.anthropic.com/v1/messages', 'https://gateway.example/team/v1/responses',
    'https://google.example/relay/v1beta/models/gemini-4-carbon:generateContent',
  ])
  expect(calls[0]?.headers.get('authorization') ?? calls[0]?.headers.get('x-api-key'))
    .toMatch(/^(?:Bearer )?anthropic-test$/)
  expect(calls[1]?.headers.get('authorization')).toBe('Bearer openai-test')
  expect(calls[2]?.headers.get('x-goog-api-key')).toBe('google-test')
  expect(calls[1]?.body.model).toBe('gpt-6.2-sol')
  expect(calls[1]?.body.store).toBe(false)
})

test('discovery omits disabled providers and keeps model IDs unmodified', async () => {
  const cfg = readProviders({ CODEX_ENABLED: 'true', OPENAI_API_KEY: 'private',
    GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'gkey', CLAUDE_ENABLED: 'false' })
  const calls: string[] = []
  const g = createGateway(cfg, async (url) => {
    calls.push(urlOf(url))
    if (urlOf(url).includes('googleapis')) return Response.json({ models: [
      { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
    ] })
    return Response.json({ data: [{ id: 'gpt-6.2-sol' }] })
  })
  expect(await g.models()).toEqual({ providers: [
    { provider: 'codex', models: ['gpt-6.2-sol'], source: 'upstream' },
    { provider: 'gemini', models: ['gemini-4-neon'], source: 'upstream' },
  ] })
  expect(calls.some(x => x.includes('anthropic'))).toBe(false)
  await expect(g.generate({ provider: 'claude', model: 'claude-opus-5-5', prompt: 'x', maxOutputTokens: 16 }))
    .rejects.toMatchObject({ code: 'provider_disabled' })
})

test('unreachable upstream does not hide other enabled providers, and their model allowlists apply', async () => {
  const g = createGateway(readProviders({ CODEX_ENABLED: 'true', OPENAI_API_KEY: 'a', GEMINI_ENABLED: 'true',
    GEMINI_API_KEY: 'b', GEMINI_MODELS: 'gemini-4-neon,gemini-4-carbon' }),
    async () => Response.json({ error: { message: 'do not return this detail' } }, { status: 403 }))
  expect(await g.models()).toEqual({ providers: [
    { provider: 'codex', models: [], error: { code: 'upstream_http_error', status: 403 } },
    { provider: 'gemini', models: ['gemini-4-carbon', 'gemini-4-neon'], source: 'configured' },
  ] })
  await expect(g.generate({ provider: 'gemini', model: 'other-model', prompt: 'x', maxOutputTokens: 16 }))
    .rejects.toMatchObject({ code: 'model_not_enabled' })
})

test('MCP authenticates and exposes retrievable, retry-safe model jobs', async () => {
  const token = 'a'.repeat(32)
  let attempts = 0
  let finish!: (r: Response) => void
  let dispatched!: () => void
  const dispatch = new Promise<void>(resolve => { dispatched = resolve })
  const config = readProviders({ CODEX_ENABLED: 'true', OPENAI_API_KEY: 'private-upstream-key' })
  const server = startUnifiedServer({ port: 0, token, providers: config, fetcher: async () => {
    attempts++
    return new Promise<Response>(resolve => { finish = resolve; dispatched() })
  } })
  const endpoint = new URL('http://127.0.0.1:' + server.port + '/mcp')
  const client = new Client({ name: 'test', version: '1' })
  try {
    expect((await fetch(endpoint, { method: 'POST' })).status).toBe(401)
    expect((await fetch(endpoint, { method: 'POST', headers: { Origin: 'https://evil.example' } })).status).toBe(403)
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: 'Bearer ' + token } } }))
    const args = { requestId: crypto.randomUUID(), provider: 'codex', model: 'gpt-6.2-sol', prompt: 'hello' }
    const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args })
    expect((await call('model_start', args)).structuredContent).toMatchObject({ jobId: args.requestId, state: 'running' })
    expect((await call('model_start', args)).structuredContent).toMatchObject({ state: 'running' })
    expect((await call('model_start', { ...args, prompt: 'different' })).isError).toBe(true)
    await dispatch
    finish(response())
    expect((await call('model_get', { jobId: args.requestId, waitMs: 1000 })).structuredContent)
      .toMatchObject({ state: 'completed', result: { text: 'ok', reportedModel: 'gpt-6.2-sol' } })
    expect(attempts).toBe(1)
  } finally {
    await client.close()
    await server.stop(true)
  }
})
