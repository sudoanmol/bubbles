import { HTTPException } from 'hono/http-exception'
import * as v from 'valibot'

import { ChatId } from './protocol'

/** Hono env for routes behind the auth middleware: `uid` is the signed-in user. */
export type AppEnv = { Bindings: CloudflareBindings; Variables: { uid: string } }

export const userDO = (env: CloudflareBindings, id: string) => env.USER.get(env.USER.idFromName(id))
export const chatDO = (env: CloudflareBindings, id: string) => env.CHAT.get(env.CHAT.idFromName(id))

/** The SHA-256 of a text, in hex. */
export async function sha256(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))

  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** Unknown or malformed chat ids are a 404, the same as chats the user is not in. */
export function parseChatId(id: string) {
  const parsed = v.safeParse(ChatId, id)

  if (!parsed.success) throw new HTTPException(404, { message: 'Chat not found' })

  return parsed.output
}
