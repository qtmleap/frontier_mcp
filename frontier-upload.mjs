#!/usr/bin/env node
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

class UploadError extends Error {}

function connection() {
  let { FRONTIER_URL: endpoint, FRONTIER_TOKEN: token } = process.env
  if (endpoint === undefined && token === undefined) {
    const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')
    const server = JSON.parse(readFileSync(file, 'utf8')).mcpServers?.frontier
    endpoint = server?.url
    const auth = server?.headers?.Authorization ?? server?.headers?.authorization
    token = /^Bearer (.+)$/i.exec(auth)?.[1]
  }
  if (!endpoint || !token || !/^[A-Za-z0-9._~-]{32,256}$/.test(token))
    throw new UploadError('Configure frontier in Claude or set both FRONTIER_URL and FRONTIER_TOKEN.')
  const url = new URL(endpoint)
  const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if (url.username || url.password || url.hash || url.search ||
      !(url.protocol === 'https:' || (local && url.protocol === 'http:')))
    throw new UploadError('Expected an HTTPS MCP endpoint or loopback HTTP.')
  return { url, token }
}

function readImages(paths) {
  if (!paths.length || paths.length > 16)
    throw new UploadError('Usage: frontier-upload.mjs IMAGE [IMAGE ...] (1-16 images)')
  let remaining = 8 * 1024 * 1024
  return paths.map((path, index) => {
    const stat = statSync(path)
    if (!stat.isFile() || stat.size > remaining)
      throw new UploadError('Expected regular files totaling at most 8 MiB.')
    const bytes = readFileSync(path)
    remaining -= bytes.length
    if (remaining < 0) throw new UploadError('Images exceed 8 MiB.')
    let mime_type
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mime_type = 'image/png'
    else if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') mime_type = 'image/jpeg'
    else if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') mime_type = 'image/webp'
    else throw new UploadError('Unsupported image at position ' + (index + 1))
    return { mime_type, data: bytes.toString('base64') }
  })
}

async function upload({ url, token }, image, id) {
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'image_upload', arguments: image } }),
  })
  if (!response.ok) throw new UploadError('Upload failed with HTTP ' + response.status)
  const reply = await response.json()
  const imageId = reply.result?.structuredContent?.imageId
  if (reply.id !== id || reply.error || reply.result?.isError ||
      typeof imageId !== 'string' || !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(imageId))
    throw new UploadError('Frontier rejected image ' + id + ' or returned an invalid response.')
  return { imageId }
}

try {
  const inputs = readImages(process.argv.slice(2))
  const client = connection()
  const images = []
  for (const input of inputs) images.push(await upload(client, input, images.length + 1))
  console.log(JSON.stringify({ images }))
} catch (error) {
  // Never log request headers, upstream bodies, or local configuration.
  console.error(error instanceof UploadError ? error.message : 'Upload failed. Check files, Claude config and Frontier connectivity.')
  process.exitCode = 1
}
