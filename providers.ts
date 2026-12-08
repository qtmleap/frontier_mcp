import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { GoogleGenAI } from '@google/genai'
import { z } from 'zod'

export const providerIds = ['claude', 'codex', 'gemini'] as const
export type Provider = typeof providerIds[number]
export const modelId = z.string().min(1).max(200).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)
const definitions = {
  claude: { defaultUrl: 'https://api.anthropic.com', version: 'v1', key: 'ANTHROPIC_API_KEY' },
  codex: { defaultUrl: 'https://api.openai.com', version: 'v1', key: 'OPENAI_API_KEY' },
  gemini: { defaultUrl: 'https://generativelanguage.googleapis.com', version: 'v1beta', key: 'GEMINI_API_KEY' },
} as const
export type ProviderConfig = { root: URL; apiKey: string; models?: string[] }
export type Providers = Partial<Record<Provider, ProviderConfig>>
export type Fetcher = (url: RequestInfo | URL, options?: RequestInit) => Promise<Response>
export type Generation = { provider: Provider; model: string; prompt: string; instructions?: string; maxOutputTokens: number }
export type Answer = { text: string; reportedModel?: string; finishReason?: string }

export class UpstreamError extends Error {
  constructor(readonly code: string, readonly status?: number) { super(code) }
}

export function readProviders(env: Record<string, string | undefined>): Providers {
  const configs: Providers = {}
  for (const provider of providerIds) {
    const prefix = provider.toUpperCase()
    const enabled = env[prefix + '_ENABLED']
    if (enabled === undefined || enabled === 'false') continue
    if (enabled !== 'true') throw Error(prefix + '_ENABLED must be true or false')
    const spec = definitions[provider]
    const apiKey = env[spec.key]?.trim()
    if (!apiKey || /[^\x21-\x7e]/.test(apiKey)) throw Error(spec.key + ' is required for ' + provider)
    let root: URL
    try {
      root = new URL(env[prefix + '_BASE_URL']?.trim() || spec.defaultUrl)
      const local = ['localhost', '127.0.0.1', '[::1]'].includes(root.hostname)
      if ((root.protocol !== 'https:' && !(local && root.protocol === 'http:')) ||
          root.username || root.password || root.search || root.hash) throw Error()
      const path = root.pathname.replace(/\/+$/, '')
      root.pathname = path.endsWith('/' + spec.version) ? path + '/' : path + '/' + spec.version + '/'
    } catch {
      throw Error(prefix + '_BASE_URL must be HTTPS (loopback HTTP is also supported), without credentials, query, or fragment')
    }
    const raw = env[prefix + '_MODELS']?.trim()
    const models = raw ? [...new Set(raw.split(',').map(v => modelId.parse(v.trim())))].sort() : undefined
    configs[provider] = { root, apiKey, models }
  }
  return configs
}

const timeout = (generating: boolean) => generating ? 600_000 : 10_000

/** Official SDK clients bound to one provider's configured root. Every request stays under that root. */
export function createClients(providers: Providers, fetcher: Fetcher = fetch) {
  function required(provider: Provider) {
    const cfg = providers[provider]
    if (!cfg) throw new UpstreamError('provider_disabled')
    return cfg
  }
  function clients(provider: Provider, timeoutMs: number, signal?: AbortSignal) {
    const cfg = required(provider)
    const versionless = new URL('../', cfg.root).href.replace(/\/$/, '')
    const deadline = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs)
    const safeFetch: Fetcher = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.origin !== cfg.root.origin || !url.pathname.startsWith(cfg.root.pathname))
        throw new UpstreamError('upstream_url_mismatch')
      const signal = init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline
      return fetcher(input, { ...init, signal, redirect: 'error' })
    }
    const options = { apiKey: cfg.apiKey, timeout: timeoutMs, fetch: safeFetch, maxRetries: 0, logLevel: 'off' as const }
    return {
      claude: () => new Anthropic({ ...options, baseURL: versionless, authToken: null }),
      codex: () => new OpenAI({ ...options, baseURL: cfg.root.href.replace(/\/$/, ''), organization: null, project: null }),
      gemini: () => new GoogleGenAI({ apiKey: cfg.apiKey, vertexai: false, httpOptions: {
        baseUrl: versionless, apiVersion: 'v1beta', timeout: timeoutMs, fetch: safeFetch,
        retryOptions: { attempts: 1 },
      } }),
    }
  }
  return { required, clients }
}

export function createGateway(providers: Providers, fetcher: Fetcher = fetch) {
  const sdkClients = createClients(providers, fetcher)
  const required = sdkClients.required
  const clients = (provider: Provider, generating: boolean) => sdkClients.clients(provider, timeout(generating))

  async function list(provider: Provider) {
    const config = required(provider)
    if (config.models) return { models: config.models, source: 'configured' as const }
    const sdk = clients(provider, false)
    const ids = new Set<string>()
    let seen = 0
    // The SDKs paginate automatically. Bound the maximum result size.
    if (provider === 'claude') {
      for await (const m of sdk.claude().models.list()) {
        if (++seen > 2000) throw new UpstreamError('upstream_model_list_limit')
        if (modelId.safeParse(m.id).success) ids.add(m.id)
      }
    } else if (provider === 'codex') {
      for await (const m of sdk.codex().models.list()) {
        if (++seen > 2000) throw new UpstreamError('upstream_model_list_limit')
        if (modelId.safeParse(m.id).success) ids.add(m.id)
      }
    } else {
      const models = await sdk.gemini().models.list({ config: { pageSize: 100 } })
      for await (const m of models) {
        if (++seen > 2000) throw new UpstreamError('upstream_model_list_limit')
        const id = modelId.safeParse(m.name?.replace(/^models\//, ''))
        if (id.success && m.supportedActions?.includes('generateContent')) ids.add(id.data)
      }
    }
    return { models: [...ids].sort(), source: 'upstream' as const }
  }

  return {
    async models() {
      return { providers: await Promise.all(providerIds.filter(p => providers[p]).map(async provider => {
        try { return { provider, ...await list(provider) } }
        catch (err) { return { provider, models: [], error: publicError(err) } }
      })) }
    },
    async generate({ provider, model, prompt, instructions, maxOutputTokens }: Generation): Promise<Answer> {
      const cfg = required(provider)
      if (!modelId.safeParse(model).success) throw new UpstreamError('invalid_model')
      if (cfg.models && !cfg.models.includes(model)) throw new UpstreamError('model_not_enabled')
      const sdk = clients(provider, true)
      let answer: Answer
      if (provider === 'claude') {
        const r = await sdk.claude().messages.create({ model, messages: [{ role: 'user', content: prompt }],
          max_tokens: maxOutputTokens, ...(instructions ? { system: instructions } : {}) })
        answer = { text: r.content.filter(x => x.type === 'text').map(x => x.text).join(''),
          reportedModel: r.model, finishReason: r.stop_reason ?? undefined }
      } else if (provider === 'codex') {
        const r = await sdk.codex().responses.create({ model, input: prompt,
          max_output_tokens: maxOutputTokens, store: false, ...(instructions ? { instructions } : {}) })
        if (r.status && !['completed', 'incomplete'].includes(r.status)) throw new UpstreamError('upstream_generation_failed')
        const output = r.output?.flatMap(item => item.type === 'message' ? item.content : []) ?? []
        answer = { text: r.output_text || output.filter(item => item.type === 'output_text').map(item => item.text).join(''), reportedModel: r.model,
          finishReason: r.incomplete_details?.reason ?? r.status }
      } else {
        const r = await sdk.gemini().models.generateContent({ model, contents: prompt,
          config: { maxOutputTokens, ...(instructions ? { systemInstruction: instructions } : {}) } })
        answer = { text: r.text ?? '', reportedModel: r.modelVersion, finishReason: r.candidates?.[0]?.finishReason }
      }
      if (!answer.text.trim()) throw new UpstreamError('upstream_no_text')
      return answer
    },
  }
}

export function publicError(err: unknown) {
  if (err instanceof UpstreamError) return { code: err.code, ...(err.status ? { status: err.status } : {}) }
  if (err && typeof err === 'object') {
    const e = err as { status?: number; name?: string }
    if (Number.isInteger(e.status) && e.status! >= 400 && e.status! <= 599) return { code: 'upstream_http_error', status: e.status }
    if (e.name?.includes('Timeout') || e.name === 'AbortError') return { code: 'upstream_timeout' }
    if (e.name?.includes('Connection') || e.name === 'TypeError') return { code: 'upstream_connection_error' }
  }
  return { code: 'upstream_request_failed' }
}
