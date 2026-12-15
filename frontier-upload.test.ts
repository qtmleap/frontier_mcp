import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const jpeg = Buffer.from('ffd8ffe00010', 'hex')
const token = 'x'.repeat(48)
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'frontier-upload-'))
  const calls: any[] = []
  const images: {imageId:string}[] = []
  const server = Bun.serve({ port:0, hostname:'127.0.0.1', async fetch(req) {
    const { id, params } = await req.json() as any
    calls.push({ authorization:req.headers.get('authorization'), params })
    if (req.url.endsWith('/redirect')) return Response.redirect(new URL('/mcp', req.url), 307)
    if (req.url.endsWith('/error')) return Response.json({jsonrpc:'2.0', id, result:{isError:true, content:[{text:token}]}})
    const entry = { imageId:crypto.randomUUID() }
    images.push(entry)
    return Response.json({ jsonrpc:'2.0', id, result:{structuredContent:{...entry,expiresAt:new Date().toISOString()}} })
  }})
  const url = new URL('/mcp',server.url).href
  await writeFile(join(dir,'.claude.json'), JSON.stringify({mcpServers:{frontier:{url,type:'http',headers:{Authorization:'Bearer '+token}}}}))
  await writeFile(join(dir,'one.png'),png)
  await writeFile(join(dir,'two.jpg'),jpeg)
  const run = async (files:string[], env:Record<string,string>={}) => {
    const p=Bun.spawn(['node',join(import.meta.dir,'frontier-upload.mjs'),...files],{
      cwd:dir, env:{PATH:process.env.PATH,CLAUDE_CONFIG_DIR:dir,...env}, stdout:'pipe', stderr:'pipe',
    })
    const [code, out, err]=await Promise.all([p.exited,new Response(p.stdout).text(),new Response(p.stderr).text()])
    expect(out+err).not.toContain(token)
    expect(out+err).not.toContain(png.toString('base64'))
    return {code,out,err}
  }
  return {calls,images,run,url,dir,async close(){server.stop(true);await rm(dir,{recursive:true,force:true})}}
}

test('CLI uploads ordered images from a Claude-configured container and prints IDs only',async()=>{
  const f=await fixture()
  try {
    const result=await f.run(['one.png','two.jpg'])
    expect(result.code).toBe(0)
    expect(JSON.parse(result.out)).toEqual({images:f.images})
    expect(f.calls).toEqual([png,jpeg].map((bytes,i)=>({
      authorization:'Bearer '+token,params:{name:'image_upload',arguments:{mime_type:i?'image/jpeg':'image/png',data:bytes.toString('base64')}}
    })))
  } finally {await f.close()}
})

test('CLI validates all files before upload and refuses redirects, unpaired overrides and remote HTTP',async()=>{
  const f=await fixture()
  try {
    await writeFile(join(f.dir,'large.png'), Buffer.concat([png,Buffer.alloc(8*1024*1024)]))
    for (const files of [[],['one.png','.claude.json'],['large.png'],Array(17).fill('one.png')])
      expect((await f.run(files)).code).toBe(1)
    for (const env of [{FRONTIER_URL:f.url},{FRONTIER_URL:'http://example.invalid',FRONTIER_TOKEN:token}])
      expect((await f.run(['one.png'],env as Record<string,string>)).code).toBe(1)
    expect(f.calls).toHaveLength(0)
    for (const path of ['/redirect','/error']) {
      const r=await f.run(['one.png'],{FRONTIER_URL:new URL(path,f.url).href, FRONTIER_TOKEN:token})
      expect(r.code).toBe(1)
      expect(r.out).toBe('')
    }
    expect(f.calls).toHaveLength(2)
  } finally {await f.close()}
})
