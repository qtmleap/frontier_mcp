import { expect, test } from 'bun:test'
import { startUnifiedServer } from './server'
import { ReviewImages } from './review'
import { readProviders } from './providers'

const png = Buffer.from('89504e470d0a1a0a', 'hex')
const image = { type: 'image/png' as const, bytes: png }
test('image IDs expire, can be deleted, and have bounded storage and request size', () => {
  const store = new ReviewImages()
  const ref = store.put(image, 10)
  expect(store.resolve([ref, ref], 11)).toEqual([image,image])
  expect(() => store.resolve([ref], 3600010)).toThrow('image_not_found')
  const large = { ...image, bytes: Buffer.alloc(5 * 1024 ** 2) }
  const r = store.put(large)
  expect(() => store.resolve([r,r])).toThrow('reference_too_large')
  expect(store.delete(r.imageId)).toBe(true)
  expect(() => store.resolve([r])).toThrow('image_not_found')
  for (let i = 0; i < 256; i++) store.put(image)
  expect(() => store.put(image)).toThrow('image_capacity_reached')
  store.clear()
})
test('upload over MCP, reuse for two jobs, delete, recover previous job without dispatch', async () => {
  const token = 'k'.repeat(32)
  let calls = 0
  const server = startUnifiedServer({ port: 0, token,
    providers: readProviders({ CODEX_ENABLED: 'true', OPENAI_API_KEY: 'fake', CODEX_OUTPUT_LIMITS: '{"test":8192}' }),
    fetcher: async (_, init) => {
      if (String(init?.body).includes('data:image/png;base64,')) calls++
      return new Response(null, { status: 524 })
    } })
  async function call(name: string, args: object) {
    const r = await fetch('http://127.0.0.1:'+server.port+'/mcp', { method:'POST',
      headers:{Authorization:'Bearer '+token, Accept:'application/json, text/event-stream','Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}) })
    return (await r.json() as any).result.structuredContent
  }
  try {
    const data = Buffer.concat([png,Buffer.alloc(2*1024**2)]).toString('base64')
    expect(await call('image_upload',{mime_type:'image/jpeg',data})).toMatchObject({error:{code:'reference_mime_mismatch'}})
    const {imageId} = await call('image_upload',{mime_type:'image/png',data})
    expect(imageId).toBeString()
    const args = {requestId:crypto.randomUUID(),provider:'codex',model:'test',prompt:'review',images:[{imageId}]}
    expect(await call('model_start',{...args,maxOutputTokens:9000})).toMatchObject({error:{code:'model_output_limit_exceeded'}})
    expect(await call('model_start',{...args,retryOf:crypto.randomUUID()})).toMatchObject({error:{code:'retry_requires_matching_failed_job'}})
    for (const requestId of [args.requestId,crypto.randomUUID()]) {
      expect(await call('model_start',{...args,requestId,retryOf:requestId===args.requestId?undefined:args.requestId})).toMatchObject({state:'running'})
      expect(await call('model_get',{jobId:requestId,waitMs:1000})).toMatchObject({state:'failed',error:{status:524}})
    }
    expect(await call('image_delete',{imageId})).toEqual({deleted:true})
    expect(await call('model_start',args)).toMatchObject({state:'failed'})
    expect(await call('model_start',{...args,requestId:crypto.randomUUID()})).toMatchObject({error:{code:'image_not_found'}})
    expect(calls).toBe(2)
  } finally { await server.stop(true) }
})
