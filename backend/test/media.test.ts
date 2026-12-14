// Photos are write-once: a retried upload of a key keeps what it first stored, so a sent photo can't be swapped for
// another (`pnpm -C backend test`).
import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Hono } from 'hono'
import { expect, it, vi } from 'vitest'

import type { ChatDO } from '../src/durable-objects/chat'
import type { AppEnv } from '../src/env'
import { UPLOADS } from '../src/limits'
import { MAX_UPLOAD_BYTES, peaksOf } from '../src/protocol'
import { media } from '../src/routes/media'

// The media routes as mounted, signed in as `a`.
const app = new Hono<AppEnv>()
  .use((c, next) => {
    c.set('uid', 'a')

    return next()
  })
  .route('/', media)

const id = '01JAX9ZZZZZZZZZZZZZZZZZZZ1'

const put = (bytes: string) =>
  app.request(
    `/${id}`,
    { method: 'PUT', headers: { 'content-type': 'image/png', 'content-length': `${bytes.length}` }, body: bytes },
    env
  )

it('keeps the first upload of a key', async () => {
  expect((await put('first')).status).toBe(204)
  expect((await put('second')).status).toBe(204)
  expect(await (await env.MEDIA.get(`a/${id}`))?.text()).toBe('first')
})

it('takes the files of a deleted message out of R2', async () => {
  const chat = '01jax9zzzzzzzzzzzzzzzzzzz1'
  const key = 'a/01JAX9ZZZZZZZZZZZZZZZZZZZ3'
  await env.MEDIA.put(key, 'audio')

  await runInDurableObject(env.CHAT.get(env.CHAT.idFromName('media-delete')), async (instance: ChatDO) => {
    instance.init(['a'])
    const voice = { key, ms: 1000, peaks: peaksOf([1]) }
    instance.write('a', { t: 'send', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ4', chat, body: '', voice })
    instance.write('a', { t: 'delete', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ5', chat, seq: 1 })

    await vi.waitFor(async () => expect(await env.MEDIA.head(key)).toBe(null))

    while (instance.fanning) await new Promise((r) => setTimeout(r))
  })
})

it('limits uploads in production, and a retry of a stored key costs nothing', async () => {
  const live = { ...env, BETTER_AUTH_URL: 'https://bubbles.test' }

  const upload = (n: number) =>
    app.request(
      `/01JAX9ZZZZZZZZZZZZZZZZZ${String(n).padStart(3, '0')}`,
      { method: 'PUT', headers: { 'content-type': 'image/png', 'content-length': '1' }, body: 'x' },
      live
    )

  for (let n = 0; n < UPLOADS.limit; n++) expect((await upload(n)).status).toBe(204)

  expect((await upload(UPLOADS.limit)).status).toBe(429)
  expect((await upload(0)).status).toBe(204)
})

// Audio players seek by asking for byte ranges; without them a voice message can only play from the start.
const rangeKey = 'a/01JAX9ZZZZZZZZZZZZZZZZZZZ2'

// `bucket` is whatever the route sees as its bindings; a stub only needs the methods the route calls.
type Bindings = Parameters<typeof app.request>[2]

const ranged = async (range?: string, bucket: Bindings = env) =>
  app.request(`/${rangeKey}`, { headers: range ? { range } : {} }, bucket)

it('serves byte ranges', async () => {
  await env.MEDIA.put(rangeKey, '0123456789')

  const normal = await ranged('bytes=4-6')
  expect(normal.status).toBe(206)
  expect(normal.headers.get('content-range')).toBe('bytes 4-6/10')
  expect(await normal.text()).toBe('456')

  const tail = await ranged('bytes=-3')
  expect(tail.status).toBe(206)
  expect(tail.headers.get('content-range')).toBe('bytes 7-9/10')
  expect(await tail.text()).toBe('789')

  const open = await ranged('bytes=4-')
  expect(open.status).toBe(206)
  expect(open.headers.get('content-range')).toBe('bytes 4-9/10')
  expect(await open.text()).toBe('456789')

  const long = await ranged('bytes=8-99')
  expect(long.headers.get('content-range')).toBe('bytes 8-9/10')
  expect(await long.text()).toBe('89')

  const first = await ranged('bytes=0-1')
  expect(first.headers.get('content-range')).toBe('bytes 0-1/10')
  expect(await first.text()).toBe('01')
})

it('serves the whole file when there is no range, or one it can not use', async () => {
  await env.MEDIA.put(rangeKey, '0123456789')

  // Several ranges and nonsense are ignored. R2 also ignores a start past the end of a file, rather than refusing it.
  for (const range of [undefined, 'bytes=0-1,4-5', 'bytes=abc', 'items=1-2', 'bytes=6-4', 'bytes=50-']) {
    const res = await ranged(range)
    expect(res.status, range).toBe(200)
    expect(res.headers.get('content-range'), range).toBe(null)
    expect(res.headers.get('accept-ranges'), range).toBe('bytes')
    expect(await res.text(), range).toBe('0123456789')
  }
})

it('answers 416 when R2 says the range is out of bounds', async () => {
  const get = () => Promise.reject(new Error('get: The requested range is not satisfiable (10039)'))
  const res = await ranged('bytes=50-', { ...env, MEDIA: { get, head: async () => ({ size: 10 }) } })

  expect(res.status).toBe(416)
  expect(res.headers.get('content-range')).toBe('bytes */10')

  expect((await ranged('bytes=50-', { ...env, MEDIA: { get, head: async () => null } })).status).toBe(404)
})

it('reads R2 once per request, and answers 404 for a missing file or a bad id', async () => {
  await env.MEDIA.put(rangeKey, '0123456789')
  const calls: string[] = []

  const MEDIA = {
    get: (key: string, options: R2GetOptions) => {
      calls.push('get')

      return env.MEDIA.get(key, options)
    },
    head: (key: string) => {
      calls.push('head')

      return env.MEDIA.head(key)
    },
  }

  expect((await ranged('bytes=2-3', { ...env, MEDIA })).status).toBe(206)
  expect((await ranged(undefined, { ...env, MEDIA })).status).toBe(200)
  expect(calls).toEqual(['get', 'get'])

  expect((await app.request('/a/01JAX9ZZZZZZZZZZZZZZZZZZZ9', {}, env)).status).toBe(404)
  expect((await app.request('/a/not-an-id', {}, env)).status).toBe(404)
})

it('stores an upload as sent, with its type', async () => {
  const bytes = 'a'.repeat(50_000)
  const key = '01JAX9ZZZZZZZZZZZZZZZZZZZ6'

  const res = await app.request(
    `/${key}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'audio/webm;codecs=opus', 'content-length': `${bytes.length}` },
      body: bytes,
    },
    env
  )

  expect(res.status).toBe(204)
  const stored = await env.MEDIA.get(`a/${key}`)
  expect(await stored?.text()).toBe(bytes)
  expect(stored?.httpMetadata?.contentType).toBe('audio/webm;codecs=opus')
})

it('refuses an upload with no length, an oversized one, or an empty one', async () => {
  const key = '01JAX9ZZZZZZZZZZZZZZZZZZZ7'

  const send = (headers: Record<string, string>, body = 'x') =>
    app.request(`/${key}`, { method: 'PUT', headers: { 'content-type': 'image/png', ...headers }, body }, env)

  expect((await send({})).status).toBe(413)
  expect((await send({ 'content-length': `${MAX_UPLOAD_BYTES + 1}` })).status).toBe(413)
  expect((await send({ 'content-length': '1.5' })).status).toBe(413)
  expect((await send({ 'content-length': '0' }, '')).status).toBe(400)
  expect(await env.MEDIA.head(`a/${key}`)).toBe(null)
})

it('does not keep an upload that is not as long as it said', async () => {
  const key = '01JAX9ZZZZZZZZZZZZZZZZZZZ8'

  const upload = async () =>
    app.request(
      `/${key}`,
      { method: 'PUT', headers: { 'content-type': 'image/png', 'content-length': '10' }, body: 'abc' },
      env
    )

  // Hono turns a failed write into a 500 (or the runtime throws); either way nothing is stored.
  const res = await upload().catch(() => null)

  expect(res?.status ?? 500).toBe(500)
  expect(await env.MEDIA.head(`a/${key}`)).toBe(null)
})

it('answers a range covering the whole file with 206', async () => {
  await env.MEDIA.put(rangeKey, '0123456789')

  for (const range of ['bytes=0-', 'bytes=0-9']) {
    const res = await ranged(range)
    expect(res.status, range).toBe(206)
    expect(res.headers.get('content-range'), range).toBe('bytes 0-9/10')
  }
})
