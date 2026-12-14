// Photos and voice messages: uploaded untouched to R2 through the API (backend/src/routes/media.ts), photos as soon as
// they're picked. A message waits in the outbox until its files are up (socket.ts).
import { MAX_UPLOAD_BYTES, mediaUrl, type Image, type Voice } from 'backend/protocol'
import { useSyncExternalStore } from 'react'
import { ulid } from 'ulid'

import { createListeners } from './listeners'

/** A file ready to upload; `key` is where it will live, so the message can name it before it's up. */
export type Media = { key: string; blob: Blob }

/** A photo ready to upload. */
export type Upload = Image & Media

/** A finished recording, ready to send. */
export type Recording = Voice & Media

/** A refusal from the server (too big, wrong type), as opposed to a failure worth retrying (network, limit, session). */
export class UploadRefused extends Error {}

/** Checks a picked photo and reads its size. The file itself uploads untouched, at full quality. */
export async function prepare(file: File, uid: string): Promise<Upload> {
  if (file.size > MAX_UPLOAD_BYTES) throw new UploadRefused('Photos can be up to 10 MB')

  const bitmap = await createImageBitmap(file).catch(() => {
    throw new UploadRefused("That file isn't a photo")
  })

  const { width: w, height: h } = bitmap

  bitmap.close()
  const upload = { key: `${uid}/${ulid()}`, w, h, blob: file }
  keep(upload)

  return upload
}

// This device's own photos and recordings load from memory, so sending one never waits on (or refetches from) the server.
const local = new Map<string, string>()

/** Shows a photo or plays a recording from its file, until it's released or the page closes. */
export function keep({ key, blob }: Media) {
  if (!local.has(key)) local.set(key, URL.createObjectURL(blob))
}

/**
 * Lets go of a file that was never sent: a photo taken out of the tray, a recording thrown away. Never one that was
 * sent, which the chat keeps showing from memory.
 */
export function release(key: string) {
  const url = local.get(key)

  if (url === undefined) return
  URL.revokeObjectURL(url)
  local.delete(key)
}

/** Lets go of every file this account kept (on sign out). */
export function releaseAll() {
  for (const url of local.values()) URL.revokeObjectURL(url)
  local.clear()
}

export const mediaSrc = (key: string) => local.get(key) ?? mediaUrl(key)

const progress = new Map<string, number>()
const uploading = new Map<string, Promise<void>>()
const listeners = createListeners()

function setProgress(key: string, value: number) {
  progress.set(key, value)
  listeners.notify()
}

/** How far the uploads of these files are together, 0 to 1; undefined while one isn't uploading in this tab. */
export function useProgress(keys: string[]) {
  return useSyncExternalStore(listeners.subscribe, () => {
    const each = keys.map((k) => progress.get(k))

    return each.every((p) => p !== undefined) ? each.reduce((a, b) => a + b, 0) / each.length : undefined
  })
}

/**
 * Uploads a file once: asking again while it's on its way (Send right after picking) waits for the same upload. A
 * failed one can be tried again. Uploading a key twice (after a reload) just stores the same bytes again.
 */
export function upload(u: Media) {
  const started = uploading.get(u.key)

  if (started) return started

  const done = put(u)

  uploading.set(u.key, done)
  done.catch(() => {
    uploading.delete(u.key)
    progress.delete(u.key)
  })

  return done
}

// XHR rather than fetch: fetch can't report upload progress.
function put(u: Media) {
  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', mediaUrl(u.key.split('/')[1]))
    xhr.setRequestHeader('content-type', u.blob.type)
    // Without a known total there's nothing to show a fraction of; the ring waits at 0 until it's done.
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && e.total > 0) setProgress(u.key, e.loaded / e.total)
    }

    xhr.onload = () => {
      if (xhr.status < 300) return resolve(setProgress(u.key, 1))

      const message = (() => {
        try {
          // SAFETY: the API's error bodies are `{ message }` (backend/src/index.ts, onError).
          return (JSON.parse(xhr.responseText) as { message?: string }).message
        } catch {
          return undefined
        }
      })()

      reject(
        xhr.status === 400 || xhr.status === 413
          ? new UploadRefused(message ?? 'Upload refused')
          : new Error(message ?? 'Upload failed')
      )
    }

    xhr.onerror = () => reject(new Error('Upload failed'))
    setProgress(u.key, 0)
    xhr.send(u.blob)
  })
}
