import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import { userDO, type AppEnv } from '../env'
import { isLocal } from '../limits'
import { MAX_UPLOAD_BYTES } from '../protocol'

// Voice is AAC in MP4 from Chrome and Safari, which every browser plays; Firefox only records Opus in WebM or Ogg.
const TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'audio/mp4', 'audio/webm', 'audio/ogg'])
const Id = /^[0-9A-Z]{26}$/

/** The first and last byte an R2 object body holds: its `range`, or all of it when none was applied. */
function span({ range, size }: R2ObjectBody) {
  if (!range) return { first: 0, last: size - 1 }
  // The runtime fills all three, so check the values, not the keys.
  const { offset, length, suffix }: { offset?: number; length?: number; suffix?: number } = range
  const first = suffix === undefined ? (offset ?? 0) : Math.max(size - suffix, 0)

  return { first, last: Math.min(first + (length ?? size - first), size) - 1 }
}

/**
 * Photos and voice messages, in R2 under `<uploader id>/<ulid>`. The client picks the ulid, so a retried upload lands
 * on the same key. A key is written once: it's served as immutable, and a file must not change after it's sent.
 * Uploads go through this Worker rather than to presigned R2 URLs: no S3 keys or bucket CORS, and the same path
 * works in local dev. Keys are unguessable and only signed-in users can read them.
 * ponytail: anyone signed in who has a key can see or play the file; check chat membership if keys ever leak.
 */
export const media = new Hono<AppEnv>()
  .put('/:id', async (c) => {
    const id = c.req.param('id')
    const type = c.req.header('content-type') ?? ''
    const size = Number(c.req.header('content-length'))

    // A recording's type carries its codec ("audio/webm;codecs=opus"), stored as sent so the browser plays it. Only the
    // bare type is checked, and types ignore case.
    if (!Id.test(id) || !TYPES.has(type.split(';')[0].trim().toLowerCase()))
      throw new HTTPException(400, { message: "That file type isn't allowed" })

    if (!Number.isInteger(size) || size > MAX_UPLOAD_BYTES)
      throw new HTTPException(413, { message: 'Files can be up to 10 MB' })

    const body = c.req.raw.body

    if (!body || !size) throw new HTTPException(400, { message: 'That file is empty' })
    const key = `${c.var.uid}/${id}`

    if (await c.env.MEDIA.head(key)) return c.body(null, 204)

    // ponytail: counts uploads, not bytes; a per-user storage quota if 10 MB files at this rate ever cost too much.
    if (!isLocal(c.env) && !(await userDO(c.env, c.var.uid).upload()))
      throw new HTTPException(429, { message: 'Too many uploads. Try again in a minute.' })

    // Streamed into R2, not held in memory, and the stream fails if the body isn't exactly as long as it said.
    const exact = new FixedLengthStream(size)

    void body.pipeTo(exact.writable).catch(() => {})
    await c.env.MEDIA.put(key, exact.readable, { httpMetadata: { contentType: type } })

    return c.body(null, 204)
  })
  .get('/:uid/:id', async (c) => {
    const id = c.req.param('id')
    const key = `${c.req.param('uid')}/${id}`

    if (!Id.test(id)) throw new HTTPException(404, { message: 'Not found' })

    // R2 reads the Range header itself: one byte range, or the whole file when it's several or nonsense.
    let obj: R2ObjectBody | null

    try {
      obj = await c.env.MEDIA.get(key, { range: c.req.raw.headers })
    } catch (error) {
      if (!String(error).includes('(10039)')) throw error
      // R2 reports bytes that don't exist this way. (Local R2 never does for a header; it sends the whole file.)
      const found = await c.env.MEDIA.head(key)

      if (!found) throw new HTTPException(404, { message: 'Not found' })

      return c.body(null, 416, { 'content-range': `bytes */${found.size}` })
    }

    if (!obj) throw new HTTPException(404, { message: 'Not found' })

    // A key's bytes never change, so the browser keeps it: scrolling back shows it from cache.
    const headers = {
      'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
      etag: obj.httpEtag,
    }

    // A byte range when asked for one: an audio player needs it to jump into a voice message it hasn't downloaded.
    const { first, last } = span(obj)

    // R2 always reports a range, and serves the whole file for one it ignores (several, nonsense, past the end). So a
    // 206 goes to a single range it honoured, even one covering the whole file: Safari's audio player won't play a file
    // whose range requests get a 200.
    const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '') ?? []
    const honoured = from ? Number(from) === first : !!to

    if (!honoured) return c.body(obj.body, 200, headers)

    return c.body(obj.body, 206, { ...headers, 'content-range': `bytes ${first}-${last}/${obj.size}` })
  })
