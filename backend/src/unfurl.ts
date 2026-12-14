import { sha256 } from './env'
import { MAX_UPLOAD_BYTES, mediaUrl, type Link } from './protocol'

/** How long a page gets to answer. */
const TIMEOUT_MS = 4_000
const USER_AGENT = 'Mozilla/5.0 (compatible; Bubbles/1.0; link preview)'

/** How much of a page is read: its tags are in <head>, and all of a huge page could fill this object's memory. */
const MAX_PAGE_BYTES = 1024 * 1024

/** Image types a card keeps. Not SVG: it can carry scripts and fetch other sites. */
const IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

/**
 * The card for a URL: its Open Graph (or Twitter, or plain HTML) title, description, image and site name. Null when
 * the page has no title or can't be fetched. Cards are kept in R2 by URL, so a link shared in many chats is fetched once.
 * The image is copied to R2 too: a viewer's browser never asks the page's host for it, so a tracking pixel sees no one.
 * ponytail: cached forever; refetch after a while if stale cards come up.
 */
export async function unfurl(env: CloudflareBindings, url: string): Promise<Link | null> {
  const key = `cards/${await sha256(url)}`
  const cached = await env.MEDIA.get(key)

  // Only this function writes under cards/: a Link as JSON.
  if (cached) return cached.json<Link>()

  const link = await fetchCard(env, url).catch(() => null)

  // Only cards are kept: a page that failed may answer next time.
  if (link) await env.MEDIA.put(key, JSON.stringify(link))

  return link
}

/**
 * Copies a card's image into R2 under `unfurl/`, served by the media route, and returns where it now is. Null if it
 * can't be fetched, isn't an image we keep or is over the upload limit; the card goes without.
 */
async function copyImage(env: CloudflareBindings, src: string) {
  // The media route's ids are 26 capitals and digits.
  const key = `unfurl/${(await sha256(src)).slice(0, 26).toUpperCase()}`

  // Copied for an earlier card (this page's, once its card was lost, or another page's using the same image).
  if (await env.MEDIA.head(key)) return mediaUrl(key)

  const res = await fetch(src, {
    headers: { 'user-agent': USER_AGENT, accept: 'image/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  const type = res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() ?? ''

  if (!res.ok || !res.body || !IMAGES.has(type) || Number(res.headers.get('content-length')) > MAX_UPLOAD_BYTES) {
    await res.body?.cancel()

    return null
  }

  const image = await readUpTo(res.body, MAX_UPLOAD_BYTES)

  if (!image) return null
  await env.MEDIA.put(key, image, { httpMetadata: { contentType: type } })

  return mediaUrl(key)
}

/**
 * A body read whole, or null once it passes `cap` bytes. The stated length can't be trusted: a host may send none, and
 * a compressed body unpacks to more than it says.
 */
async function readUpTo(body: ReadableStream<Uint8Array>, cap: number) {
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0

  for (;;) {
    const { done, value } = await reader.read()

    if (done) break
    size += value.byteLength

    if (size > cap) {
      await reader.cancel()

      return null
    }

    chunks.push(value)
  }

  const all = new Uint8Array(size)
  let at = 0

  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.byteLength
  }

  return all
}

async function fetchCard(env: CloudflareBindings, url: string): Promise<Link | null> {
  const res = await fetch(url, {
    headers: { 'user-agent': USER_AGENT, accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })

  if (!res.ok || !res.body || !res.headers.get('content-type')?.includes('text/html')) {
    await res.body?.cancel()

    return null
  }

  const meta = new Map<string, string>()
  let title = ''
  let headDone = false

  const page = new HTMLRewriter()
    .on('meta', {
      element(el) {
        const name = el.getAttribute('property') ?? el.getAttribute('name')
        const content = el.getAttribute('content')

        if (name && content && !meta.has(name.toLowerCase())) meta.set(name.toLowerCase(), decode(content.trim()))
      },
    })
    .on('head', {
      element(el) {
        el.onEndTag(() => {
          headDone = true
        })
      },
    })
    .on('head > title', {
      text(t) {
        title += t.text
      },
    })
    .transform(res)
    .body!.getReader()

  // The handlers run as the page is read; nothing read is kept. Its tags are in <head>, so reading stops there. A page
  // with no </head> is read up to the cap.
  for (let read = 0; read < MAX_PAGE_BYTES && !headDone;) {
    const { done, value } = await page.read()

    if (done) break
    read += value.byteLength
  }

  await page.cancel()

  const pick = (...names: string[]) => names.map((n) => meta.get(n)).find(Boolean) ?? null
  const final = new URL(res.url || url)
  const heading = pick('og:title', 'twitter:title') ?? decode(title.trim())

  if (!heading) return null
  const image = pick('og:image', 'og:image:url', 'twitter:image')
  const src = image && URL.canParse(image, final.href) ? new URL(image, final) : null

  return {
    url,
    site: pick('og:site_name') ?? final.hostname.replace(/^www\./, ''),
    title: heading.slice(0, 200),
    description: pick('og:description', 'twitter:description', 'description')?.slice(0, 300) ?? null,
    image: src?.protocol === 'https:' ? await copyImage(env, src.href).catch(() => null) : null,
  }
}

const ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
  ['nbsp', ' '],
])

/** A numeric entity's character; anything that isn't a character (zero, a surrogate, past U+10FFFF) is U+FFFD, as in HTML. */
const codePoint = (n: number) =>
  n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : '\uFFFD'

/** HTMLRewriter hands text and attributes over as written, entities and all. */
const decode = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e: string) =>
    e[0] !== '#'
      ? (ENTITIES.get(e.toLowerCase()) ?? whole)
      : codePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)))
  )
