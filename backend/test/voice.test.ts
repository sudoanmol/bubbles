// Voice messages: a frame holds a recording on its own, and UserDO only takes one its sender uploaded
// (`pnpm -C backend test`).
import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import * as v from 'valibot'
import { expect, it } from 'vitest'

import type { UserDO } from '../src/durable-objects/user'
import { ClientFrame, peaksOf } from '../src/protocol'

const chat = '01jax9zzzzzzzzzzzzzzzzzzz1'
const voice = (key: string) => ({ key, ms: 1000, peaks: peaksOf([1]) })

const frame = (
  cid: string,
  key: string,
  over: { body?: string; images?: { key: string; w: number; h: number }[] } = {}
) => ({
  t: 'send',
  cid,
  chat,
  body: '',
  voice: voice(key),
  ...over,
})

it('takes a voice message only on its own', () => {
  const key = 'a/01JAX9ZZZZZZZZZZZZZZZZZZZ1'
  expect(v.safeParse(ClientFrame, frame('01JAX9ZZZZZZZZZZZZZZZZZZZ1', key)).success).toBe(true)
  expect(v.safeParse(ClientFrame, frame('01JAX9ZZZZZZZZZZZZZZZZZZZ1', key, { body: 'caption' })).success).toBe(false)
  expect(
    v.safeParse(ClientFrame, frame('01JAX9ZZZZZZZZZZZZZZZZZZZ1', key, { images: [{ key, w: 1, h: 1 }] })).success
  ).toBe(false)
})

it("refuses someone else's recording, and one that never uploaded", async () => {
  const theirs = 'other/01JAX9ZZZZZZZZZZZZZZZZZZZ2'
  await env.MEDIA.put(theirs, 'audio')

  await runInDurableObject(env.USER.get(env.USER.idFromName('voice-a')), async (instance: UserDO, state) => {
    const { 0: client, 1: server } = new WebSocketPair()
    state.acceptWebSocket(server)
    const sent: string[] = []
    client.accept()
    client.addEventListener('message', (e) => void sent.push(String(e.data)))

    await instance.handle(server, JSON.stringify(frame('01JAX9ZZZZZZZZZZZZZZZZZZZ3', theirs)))
    await instance.handle(
      server,
      JSON.stringify(frame('01JAX9ZZZZZZZZZZZZZZZZZZZ4', 'voice-a/01JAX9ZZZZZZZZZZZZZZZZZZZ5'))
    )
    await new Promise((r) => setTimeout(r, 20))

    expect(sent.map((s) => JSON.parse(s))).toMatchObject([
      { t: 'error', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ3', message: "The voice message didn't upload" },
      { t: 'error', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ4', message: "The voice message didn't upload" },
    ])
  })
})
