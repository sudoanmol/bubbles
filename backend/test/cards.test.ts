// Link cards in the Workers runtime: the card follows the message as a patch, and an edit that drops the link
// before the page answers leaves no stale card (`pnpm -C backend test`).
import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { afterEach, expect, it, vi } from 'vitest'

import type { ChatDO } from '../src/durable-objects/chat'
import { sha256 } from '../src/env'
import { MAX_UPLOAD_BYTES } from '../src/protocol'
import { unfurl } from '../src/unfurl'

const card = { url: 'https://x.com/a', site: 'x.com', title: 'X', description: null, image: null }

/** Answers like a page that has the card, without the network. */
async function seed() {
  await env.MEDIA.put(`cards/${await sha256(card.url)}`, JSON.stringify(card))
  expect(await unfurl(env, card.url)).toEqual(card)
}

const send = (body: string) => ({ t: 'send', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ1', chat: 'cards', body }) as const
const settle = () => new Promise((r) => setTimeout(r, 50))

it('adds the card with a patch after the message', async () => {
  await seed()
  await runInDurableObject(env.CHAT.get(env.CHAT.idFromName('cards')), async (instance: ChatDO) => {
    instance.init(['a', 'b'])
    expect(instance.write('a', send(`look ${card.url}`))).toMatchObject({ seq: 1, link: null })
    await settle()
    expect(instance.messages('a')).toMatchObject([
      { seq: 1, link: card, rev: 2 },
      { seq: 2, kind: 'patch', link: card },
    ])
  })
})

it('drops a card whose link was edited away while the page loaded', async () => {
  await seed()
  await runInDurableObject(env.CHAT.get(env.CHAT.idFromName('cards-edit')), async (instance: ChatDO) => {
    instance.init(['a'])
    instance.write('a', send(card.url))
    instance.write('a', {
      t: 'edit',
      cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ2',
      chat: 'cards-edit',
      seq: 1,
      body: 'never mind',
    })
    await settle()
    expect(instance.messages('a')).toMatchObject([{ seq: 1, body: 'never mind', link: null }, { seq: 2 }])
  })
})

afterEach(() => vi.unstubAllGlobals())

/** A page with this og:image (one per test: a copied image is kept), and the image itself, without the network. */
const web = (imageType: string, image: BodyInit = 'pixel', src = 'https://cdn.test/pixel') =>
  vi.stubGlobal('fetch', async (url: string) =>
    url.endsWith('.html')
      ? new Response(`<head><title>T</title><meta property="og:image" content="${src}"></head>`, {
          headers: { 'content-type': 'text/html' },
        })
      : new Response(image, { headers: { 'content-type': imageType, 'content-length': '5' } })
  )

// A viewer's browser must never ask the page's host for the image: that would hand a tracker their IP.
it("serves a card's image from R2, never from the page's host", async () => {
  web('image/png')
  const link = await unfurl(env, 'https://page.test/copied.html')
  expect(link?.image).toMatch(/^\/api\/media\/unfurl\/[0-9A-Z]{26}$/)
  expect(await (await env.MEDIA.get(link!.image!.replace('/api/media/', '')))?.text()).toBe('pixel')
})

it("leaves out an image that isn't one we keep", async () => {
  web('image/svg+xml', 'pixel', 'https://cdn.test/svg')
  expect((await unfurl(env, 'https://page.test/svg.html'))?.image).toBe(null)
})

// A stated length is only a claim: a compressed body unpacks to more, and R2 must not fill with whatever a host sends.
it('leaves out an image that turns out bigger than the upload limit', async () => {
  web('image/png', new Uint8Array(MAX_UPLOAD_BYTES + 1), 'https://cdn.test/huge')
  expect((await unfurl(env, 'https://page.test/huge.html'))?.image).toBe(null)
})

// A character reference that names no character must not sink the card, or throw out of the page's own title.
it('decodes character references, and puts U+FFFD for ones that are not characters', async () => {
  vi.stubGlobal(
    'fetch',
    async () =>
      new Response('<head><title>A &amp; B &#x41; &#99999999; &#0; &#xD800; &#128512;</title></head>', {
        headers: { 'content-type': 'text/html' },
      })
  )

  expect((await unfurl(env, 'https://page.test/entities.html'))?.title).toBe('A & B A � � � 😀')
})

// Everything a card needs is in <head>; a long page after it isn't downloaded.
it('stops reading a page at the end of its head', async () => {
  let pulled = 0
  let cancelled = false
  const enc = new TextEncoder()

  vi.stubGlobal(
    'fetch',
    async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(
              enc.encode(pulled++ ? '<p>and on it goes</p>'.repeat(50) : '<head><title>T</title></head>')
            )
          },
          cancel() {
            cancelled = true
          },
        }),
        { headers: { 'content-type': 'text/html' } }
      )
  )

  expect((await unfurl(env, 'https://page.test/long.html'))?.title).toBe('T')
  // The cap is 1 MB, about a thousand of these chunks; stopping at </head> takes a handful.
  expect(pulled).toBeLessThan(50)
  expect(cancelled).toBe(true)
})

it('does not fetch an image it already holds', async () => {
  const src = 'https://cdn.test/held'
  const key = `unfurl/${(await sha256(src)).slice(0, 26).toUpperCase()}`
  await env.MEDIA.put(key, 'kept')
  const fetched: string[] = []

  vi.stubGlobal('fetch', async (url: string) => {
    fetched.push(url)

    return new Response(`<head><title>T</title><meta property="og:image" content="${src}"></head>`, {
      headers: { 'content-type': 'text/html' },
    })
  })

  expect((await unfurl(env, 'https://page.test/held.html'))?.image).toBe(`/api/media/${key}`)
  expect(fetched).toEqual(['https://page.test/held.html'])
  expect(await (await env.MEDIA.get(key))?.text()).toBe('kept')
})
