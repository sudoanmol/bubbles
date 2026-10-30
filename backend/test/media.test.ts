// Photos are write-once: a retried upload of a key keeps what it first stored, so a sent photo can't be swapped for
// another (`pnpm -C backend test`).
import { env } from 'cloudflare:workers'
import { Hono } from 'hono'
import { expect, it } from 'vitest'

import type { AppEnv } from '../src/env'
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

// Audio players seek by asking for byte ranges; without them a voice message can only play from the start.
it('serves byte ranges', async () => {
  const key = 'a/01JAX9ZZZZZZZZZZZZZZZZZZZ2'
  await env.MEDIA.put(key, '0123456789')

  const res = await app.request(`/${key}`, { headers: { range: 'bytes=4-6' } }, env)
  expect(res.status).toBe(206)
  expect(res.headers.get('content-range')).toBe('bytes 4-6/10')
  expect(await res.text()).toBe('456')

  const tail = await app.request(`/${key}`, { headers: { range: 'bytes=-3' } }, env)
  expect(tail.headers.get('content-range')).toBe('bytes 7-9/10')
  expect(await tail.text()).toBe('789')

  // Past the end there's nothing to send; a header we can't read just gets the whole file.
  const past = await app.request(`/${key}`, { headers: { range: 'bytes=50-' } }, env)
  expect(past.status).toBe(416)
  expect(past.headers.get('content-range')).toBe('bytes */10')

  const nonsense = await app.request(`/${key}`, { headers: { range: 'bytes=abc' } }, env)
  expect(nonsense.status).toBe(200)
  expect(await nonsense.text()).toBe('0123456789')

  const long = await app.request(`/${key}`, { headers: { range: 'bytes=8-99' } }, env)
  expect(long.headers.get('content-range')).toBe('bytes 8-9/10')
})
