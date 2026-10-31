import { Hono } from 'hono'
import { HTTPException } from 'hono/http-exception'

import { userDO, type AppEnv } from '../env'
import { isLocal } from '../limits'
import { MAX_UPLOAD_BYTES } from '../protocol'

// Voice is AAC in MP4 from Chrome and Safari, which every browser plays; Firefox only records Opus in WebM or Ogg.
const TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'audio/mp4', 'audio/webm', 'audio/ogg'])
const Id = /^[0-9A-Z]{26}$/

/**
 * The bytes a Range header asks for in a file of `size`, or 'unsatisfiable' if none exist. One we can't read (several
 * ranges, or nonsense) is ignored, which answers with the whole file.
 */
function byteRange(header: string | undefined, size: number) {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? '') ?? []

  if (!from && !to) return null

  // "bytes=-3": the last three.
  if (!from) {
    const length = Math.min(Number(to), size)

    return length ? { offset: size - length, length } : 'unsatisfiable'
  }

  const offset = Number(from)
  const end = to ? Math.min(Number(to), size - 1) : size - 1

  return offset <= end ? { offset, length: end - offset + 1 } : 'unsatisfiable'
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

    if (!(size <= MAX_UPLOAD_BYTES)) throw new HTTPException(413, { message: 'Files can be up to 10 MB' })
    const key = `${c.var.uid}/${id}`

    if (await c.env.MEDIA.head(key)) return c.body(null, 204)

    // ponytail: counts uploads, not bytes; a per-user storage quota if 10 MB files at this rate ever cost too much.
    if (!isLocal(c.env) && !(await userDO(c.env, c.var.uid).upload()))
      throw new HTTPException(429, { message: 'Too many uploads. Try again in a minute.' })
    const body = await c.req.arrayBuffer()

    if (body.byteLength > MAX_UPLOAD_BYTES) throw new HTTPException(413, { message: 'Files can be up to 10 MB' })
    await c.env.MEDIA.put(key, body, { httpMetadata: { contentType: type } })

    return c.body(null, 204)
  })
  .get('/:uid/:id', async (c) => {
    const id = c.req.param('id')
    const key = `${c.req.param('uid')}/${id}`
    const found = Id.test(id) ? await c.env.MEDIA.head(key) : null

    if (!found) throw new HTTPException(404, { message: 'Not found' })
    // A byte range when asked for one: an audio player needs it to jump into a voice message it hasn't downloaded.
    const range = byteRange(c.req.header('range'), found.size)

    if (range === 'unsatisfiable') return c.body(null, 416, { 'content-range': `bytes */${found.size}` })
    const obj = await c.env.MEDIA.get(key, range ? { range } : undefined)

    if (!obj) throw new HTTPException(404, { message: 'Not found' })

    // A key's bytes never change, so the browser keeps it: scrolling back shows it from cache.
    const headers = {
      'content-type': obj.httpMetadata?.contentType ?? 'application/octet-stream',
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
      'accept-ranges': 'bytes',
      etag: obj.httpEtag,
    }

    if (!range) return c.body(obj.body, 200, headers)

    return c.body(obj.body, 206, {
      ...headers,
      'content-range': `bytes ${range.offset}-${range.offset + range.length - 1}/${found.size}`,
    })
  })
