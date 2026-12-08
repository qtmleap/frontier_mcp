import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { publicError, readProviders } from './providers'
import { createImageService, readImageOptions } from './image'
import { startUnifiedServer } from './server'

// Minimal valid signatures are enough: the service checks magic bytes, it does not decode pixels.
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.from('png-body')])
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-body')])
const webp = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP'), Buffer.from('webp-body')])
const urlOf = (url: RequestInfo | URL) => url instanceof Request ? url.url : String(url)
const openaiImage = (bytes = png) => Response.json({ created: 1, data: [{ b64_json: bytes.toString('base64') }] })
const geminiImage = (bytes = png, mimeType = 'image/png') => Response.json({ modelVersion: 'gemini-image-x',
  candidates: [{ content: { parts: [{ text: 'here you go' }, { inlineData: { mimeType, data: bytes.toString('base64') } }] } }] })
const both = { CODEX_ENABLED: 'true', OPENAI_API_KEY: 'openai-test', GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'google-test' }

let dir: string
let workspace: string
let outside: string
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'unified-image-'))
  workspace = join(dir, 'workspace')
  outside = join(dir, 'outside')
  await mkdir(join(workspace, 'art'), { recursive: true })
  await mkdir(outside)
  await writeFile(join(workspace, 'art', 'pose.png'), png)
  await writeFile(join(workspace, 'art', 'outfit.webp'), webp)
  await writeFile(join(outside, 'secret.png'), png)
  await symlink(join(outside, 'secret.png'), join(workspace, 'art', 'escape.png'))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

test('OpenAI default route uses images.generate with the legacy model, auth and PNG contract', async () => {
  const calls: Array<{ url: string; headers: Headers; body: Record<string, unknown> }> = []
  const images = createImageService({ providers: readProviders({ ...both, CODEX_BASE_URL: 'https://gateway.example/team' }),
    options: readImageOptions({}, 'http'), fetcher: async (url, init) => {
      calls.push({ url: urlOf(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
      expect(init?.redirect).toBe('error')
      return openaiImage()
    } })
  const result = await images.generate({ prompt: 'a cat' })
  expect(result).toMatchObject({ provider: 'codex', model: 'gpt-image-2', mimeType: 'image/png' })
  expect(Buffer.from(result.data, 'base64').equals(png)).toBe(true)
  expect(result.path).toBeUndefined()
  expect(calls).toHaveLength(1)
  expect(calls[0]?.url).toBe('https://gateway.example/team/v1/images/generations')
  expect(calls[0]?.headers.get('authorization')).toBe('Bearer openai-test')
  expect(calls[0]?.body).toMatchObject({ model: 'gpt-image-2', prompt: 'a cat', n: 1 })
})

test('OpenAI references use images.edit multipart with ordered image[] parts and PNG output', async () => {
  let form!: FormData
  let target = ''
  const images = createImageService({ providers: readProviders(both),
    options: readImageOptions({ CODEX_IMAGE_MODEL: 'gpt-image-9', MODEL_MCP_WORKSPACE: workspace }, 'stdio'),
    fetcher: async (url, init) => {
      target = urlOf(url)
      form = await new Request(target, { method: 'POST', body: init?.body as BodyInit, headers: init?.headers }).formData()
      return openaiImage()
    } })
  await images.generate({ prompt: 'combine', reference_images: [
    { path: 'art/pose.png' },
    { mime_type: 'image/jpeg', data: jpeg.toString('base64') },
    { path: join(workspace, 'art', 'outfit.webp') },
  ] })
  expect(target).toBe('https://api.openai.com/v1/images/edits')
  expect(form.get('model')).toBe('gpt-image-9')
  expect(form.get('output_format')).toBe('png')
  const parts = form.getAll('image[]') as File[]
  expect(parts.map(p => p.type)).toEqual(['image/png', 'image/jpeg', 'image/webp'])
  expect(Buffer.from(await parts[1]!.arrayBuffer()).equals(jpeg)).toBe(true)
})

test('Gemini route uses the official generateContent image path with ordered inline references', async () => {
  const calls: Array<{ url: string; headers: Headers; body: any }> = []
  const images = createImageService({ providers: readProviders({ ...both, GEMINI_BASE_URL: 'https://google.example/relay' }),
    options: readImageOptions({ GEMINI_IMAGE_MODEL: 'gemini-image-x' }, 'http'), fetcher: async (url, init) => {
      calls.push({ url: urlOf(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) })
      return geminiImage()
    } })
  const result = await images.generate({ prompt: 'paint', provider: 'gemini',
    reference_images: [{ mime_type: 'image/webp', data: webp.toString('base64') }] })
  expect(result).toMatchObject({ provider: 'gemini', model: 'gemini-image-x', mimeType: 'image/png' })
  expect(calls[0]?.url).toBe('https://google.example/relay/v1beta/models/gemini-image-x:generateContent')
  expect(calls[0]?.headers.get('x-goog-api-key')).toBe('google-test')
  const parts = calls[0]?.body.contents[0].parts
  expect(parts[0]).toEqual({ inlineData: { mimeType: 'image/webp', data: webp.toString('base64') } })
  expect(parts[1]).toEqual({ text: 'paint' })
  expect(calls[0]?.body.generationConfig.responseModalities).toContain('IMAGE')
})

test('disabled providers, unconfigured Gemini model, upstream failures and bad images fail closed', async () => {
  let response = () => Response.json({ error: { message: 'private-body' } }, { status: 403 })
  let calls = 0
  const svc = (env: Record<string, string>, opts: Record<string, string> = {}) => createImageService({
    providers: readProviders(env), options: readImageOptions(opts, 'http'),
    fetcher: async () => { calls++; return response() } })
  const err = (p: Promise<unknown>) => p.then(() => null, publicError)
  expect(await err(svc({ GEMINI_ENABLED: 'true', GEMINI_API_KEY: 'g' }).generate({ prompt: 'x' })))
    .toEqual({ code: 'provider_disabled' })
  expect(await err(svc(both).generate({ prompt: 'x', provider: 'gemini' }))).toEqual({ code: 'image_model_not_configured' })
  expect(await err(svc(both).generate({ prompt: 'x', provider: 'claude' as never }))).toEqual({ code: 'image_provider_unsupported' })
  expect(await err(svc(both, { CODEX_IMAGE_MODELS: 'gpt-image-2' }).generate({ prompt: 'x', model: 'gpt-image-other' })))
    .toEqual({ code: 'model_not_enabled' })
  expect(calls).toBe(0)
  expect(await err(svc(both).generate({ prompt: 'x' }))).toEqual({ code: 'upstream_http_error', status: 403 })
  response = () => openaiImage(jpeg)
  expect(await err(svc(both).generate({ prompt: 'x' }))).toEqual({ code: 'upstream_invalid_image' })
  response = () => Response.json({ candidates: [{ content: { parts: [{ text: 'refused' }] } }] })
  expect(await err(svc(both, { GEMINI_IMAGE_MODEL: 'g' }).generate({ prompt: 'x', provider: 'gemini' })))
    .toEqual({ code: 'upstream_no_image' })
  expect(await err(svc(both).generate({ prompt: 'x',
    reference_images: [{ mime_type: 'image/png', data: jpeg.toString('base64') }] }))).toEqual({ code: 'reference_mime_mismatch' })
  expect(await err(svc(both).generate({ prompt: 'x',
    reference_images: [{ mime_type: 'image/png', data: 'not base64!' }] }))).toEqual({ code: 'invalid_reference_image' })
})

test('path references are confined to configured roots and disabled over HTTP by default', async () => {
  let calls = 0
  const svc = (env: Record<string, string>, transport: 'stdio' | 'http') => createImageService({
    providers: readProviders(both), options: readImageOptions(env, transport),
    fetcher: async () => { calls++; return openaiImage() } })
  const err = (p: Promise<unknown>) => p.then(() => null, publicError)
  const ref = (path: string) => ({ prompt: 'x', reference_images: [{ path }] })
  expect(await err(svc({ MODEL_MCP_WORKSPACE: workspace }, 'http').generate(ref('art/pose.png'))))
    .toEqual({ code: 'reference_path_not_allowed' })
  const http = svc({ MODEL_MCP_WORKSPACE: workspace, MODEL_MCP_MOUNTED_ROOTS: workspace }, 'http')
  const stdio = svc({ MODEL_MCP_WORKSPACE: workspace }, 'stdio')
  for (const s of [http, stdio]) {
    expect(await err(s.generate(ref(join(outside, 'secret.png'))))).toEqual({ code: 'reference_path_not_allowed' })
    expect(await err(s.generate(ref('../outside/secret.png')))).toEqual({ code: 'reference_path_not_allowed' })
    expect(await err(s.generate(ref('art/escape.png')))).toEqual({ code: 'reference_path_not_allowed' })
    expect(await err(s.generate(ref('art/missing.png')))).toEqual({ code: 'reference_not_found' })
    expect(await err(s.generate(ref('art')))).toEqual({ code: 'reference_not_found' })
  }
  expect(calls).toBe(0)
  await http.generate(ref('art/pose.png'))
  await stdio.generate(ref('art/pose.png'))
  expect(calls).toBe(2)
})

test('HTTP MCP returns inline image content, keeps body limits and rejects Claude routing', async () => {
  const token = 'b'.repeat(32)
  const imagesDir = join(dir, 'http-images')
  const server = startUnifiedServer({ port: 0, token, providers: readProviders(both),
    imageOptions: readImageOptions({ MODEL_MCP_IMAGES_DIR: imagesDir }, 'http'),
    fetcher: async () => openaiImage() })
  const endpoint = new URL('http://127.0.0.1:' + server.port + '/mcp')
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: 'Bearer ' + token } } }))
    const tool = (await client.listTools()).tools.find(t => t.name === 'generate_image')
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(['model', 'prompt', 'provider', 'reference_images'])
    const result = await client.callTool({ name: 'generate_image', arguments: { prompt: 'cat',
      reference_images: [{ mime_type: 'image/png', data: png.toString('base64') }] } })
    expect(result.isError).toBeFalsy()
    const content = result.content as Array<Record<string, string>>
    expect(content.find(c => c.type === 'image')).toEqual({ type: 'image', mimeType: 'image/png', data: png.toString('base64') })
    const structured = result.structuredContent as Record<string, string>
    expect(structured).toMatchObject({ provider: 'codex', model: 'gpt-image-2', mimeType: 'image/png' })
    expect(structured.data).toBeUndefined()
    expect(structured.path?.startsWith(imagesDir + '/')).toBe(true)
    expect((await readFile(structured.path!)).equals(png)).toBe(true)
    expect((await client.callTool({ name: 'generate_image', arguments: { prompt: 'x', provider: 'claude' } })).isError).toBe(true)

    const headers = { Authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    const big = 'A'.repeat(3 * 1024 * 1024)
    const other = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1,
      method: 'tools/call', params: { name: 'model_start', arguments: { prompt: big } } }) })
    expect(other.status).toBe(413)
    const tooBig = await fetch(endpoint, { method: 'POST', headers, body: 'x'.repeat(13 * 1024 * 1024) })
    expect(tooBig.status).toBe(413)
  } finally {
    await client.close()
    await server.stop(true)
  }
})

test('stdio transport needs no bearer token, resolves legacy paths from the workspace and saves a PNG path', async () => {
  const seen: string[] = []
  const upstream = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    seen.push(new URL(req.url).pathname + ' ' + req.headers.get('authorization'))
    return openaiImage()
  } })
  const imagesDir = join(dir, 'stdio-images')
  const client = new Client({ name: 'test', version: '1' })
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ['--no-env-file', join(import.meta.dir, 'server.ts'), '--transport', 'stdio'], stderr: 'pipe',
      env: { PATH: process.env.PATH ?? '', CODEX_ENABLED: 'true', OPENAI_API_KEY: 'stdio-key',
        CODEX_BASE_URL: 'http://127.0.0.1:' + upstream.port, MODEL_MCP_WORKSPACE: workspace, MODEL_MCP_IMAGES_DIR: imagesDir } }))
    const result = await client.callTool({ name: 'generate_image',
      arguments: { prompt: 'pose', reference_images: [{ path: 'art/pose.png' }] } })
    expect(result.isError).toBeFalsy()
    const structured = result.structuredContent as Record<string, string>
    expect((await readFile(structured.path!)).equals(png)).toBe(true)
    expect((result.content as Array<{ type: string }>).some(c => c.type === 'image')).toBe(true)
    expect(seen).toEqual(['/v1/images/edits Bearer stdio-key'])
  } finally {
    await client.close()
    await upstream.stop(true)
  }
})
