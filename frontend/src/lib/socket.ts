import type { QueryClient } from '@tanstack/react-query'
import {
  applyPatch,
  PING_MS,
  previewText,
  ServerFrame,
  type ClientFrame,
  type InboxItem,
  type Message,
  type Patch,
} from 'backend/protocol'
import { WebSocket } from 'partysocket'
import { useSyncExternalStore } from 'react'
import { monotonicFactory } from 'ulid'
import * as v from 'valibot'

import {
  applyPresence,
  applyRead,
  bumpInbox,
  chatQuery,
  clearUnread,
  inboxQuery,
  messagesQuery,
  outboxQuery,
  upsertMessages,
} from './api'
import { cursor, toReplay, type LocalMessage, type Pending } from './log'
import { allOutbox, currentUid, deleteOutbox, saveMessages, saveOutbox } from './store'
import { startTyping, stopTyping } from './typing'
import { upload, UploadRefused, type Recording, type Upload } from './upload'

let socket: WebSocket | null = null

// Dev only: a hot update would load a second copy of this module, with no socket and stuck on "connecting", while the
// first keeps the real one. Reload the page instead.
import.meta.hot?.accept(() => location.reload())

// Monotonic so two messages written in the same millisecond still sort, and replay, in the order they were written.
const ulid = monotonicFactory()

// Outbox writes and sends run one at a time, in the order they were made: a frame goes out only once it is in
// IndexedDB, so a reload can't lose it, and never ahead of an older unsent one (the replay on connect included).
let outbound: Promise<void> = Promise.resolve()

const queue = (work: () => Promise<void>) => {
  outbound = outbound.then(work).catch((error) => console.error(error))
}

/** `connecting` covers the first connect and every reconnect; `offline` is when the browser says there's no network. */
export type Connection = 'online' | 'connecting' | 'offline'

let connection: Connection = 'connecting'
const listeners = new Set<() => void>()

function setConnection(next: Connection) {
  if (next === connection) return
  connection = next
  listeners.forEach((l) => l())
}

export function useConnection() {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)

      return () => listeners.delete(l)
    },
    () => connection
  )
}

/** The wire frame of an outbox entry, without the local-only fields. */
const frame = (p: Pending) =>
  JSON.stringify(p, (key, value) => (key === 'failed' || key === 'local' || key === 'files' ? undefined : value))

// Upload failures in a row, which set how long the socket stays closed before it reconnects.
let uploadFailures = 0
let reopen: ReturnType<typeof setTimeout> | undefined

/**
 * Sends an outbox entry once its files are up (photos usually are, as they upload when picked). A file the server
 * won't take marks the message not sent. Any other upload failure closes the socket, like a failed write on the
 * server, so nothing written after this message overtakes it. It reopens after a pause that doubles while uploads keep
 * failing (`reconnect()` alone would retry at once, file and all, in a loop), and the outbox then replays in order.
 */
async function transmit(queryClient: QueryClient, ws: WebSocket, p: Pending) {
  try {
    if (p.t === 'send' && p.files?.length) {
      await Promise.all(p.files.map(upload))
      uploadFailures = 0
    }
  } catch (error) {
    if (error instanceof UploadRefused) return refused(queryClient, p.cid)
    ws.close()
    reopen = setTimeout(() => ws.reconnect(), Math.min(2_000 * 2 ** uploadFailures++, 60_000))

    return
  }

  if (ws.readyState === WebSocket.OPEN) ws.send(frame(p))
}

const setOutbox = (queryClient: QueryClient, update: (outbox: Pending[]) => Pending[]) =>
  queryClient.setQueryData<Pending[]>(outboxQuery.queryKey, (outbox) => outbox && update(outbox))

/** Puts an entry in the outbox and, once it is stored, sends it if connected. Offline, the next connect replays it. */
function enqueue(queryClient: QueryClient, p: Pending, andSend = true) {
  setOutbox(queryClient, (outbox) =>
    [...outbox.filter((q) => q.cid !== p.cid), p].sort((a, b) => (a.cid < b.cid ? -1 : 1))
  )
  queue(async () => {
    await saveOutbox(p)

    if (andSend && socket?.readyState === WebSocket.OPEN) await transmit(queryClient, socket, p)
  })
}

function dequeue(queryClient: QueryClient, cid: string) {
  setOutbox(queryClient, (outbox) => outbox.filter((p) => p.cid !== cid))
  queue(() => deleteOutbox(cid))
}

/** Opens the device's single socket (held by the user's UserDO) and feeds frames into the cache and the store. */
export function connect(queryClient: QueryClient) {
  const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`)

  // Derived from the facts on every event, since the socket and the browser's online/offline events race.
  const sync = () =>
    setConnection(!navigator.onLine ? 'offline' : ws.readyState === WebSocket.OPEN ? 'online' : 'connecting')

  for (const e of ['online', 'offline'] as const) window.addEventListener(e, sync)
  ws.addEventListener('close', sync)

  // Heartbeat: the server answers each ping (without waking up), which also keeps this device "online". A ping still
  // unanswered at the next beat means the connection died without closing (a network switch, a sleeping laptop), so
  // reconnect now instead of waiting minutes for the OS to notice.
  let answered = true

  const beat = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) return

    if (!answered) return ws.reconnect()
    answered = false
    ws.send('ping')
  }, PING_MS)

  ws.addEventListener('open', () => {
    sync()
    answered = true
    // Reads sent before this connect may have been lost with the old socket; the chat on screen sends its read again.
    readSent.clear()
    // Anything unsent, from this session or an earlier one, goes again in the order it was written, except what the
    // server refused, which waits for Retry. Resending what the server already has is harmless: it dedupes on `cid`.
    queue(async () => {
      const stored = await allOutbox()
      const held = queryClient.getQueryData<Pending[]>(outboxQuery.queryKey) ?? []

      for (const p of toReplay(stored, held)) {
        if (ws.readyState !== WebSocket.OPEN) break
        await transmit(queryClient, ws, p)
      }
    })
    // Catch up on whatever was written while connecting or away, the first connect included: the inbox, and every
    // chat on screen, with its members' reads and presence. Chats not on screen sync when opened.
    void queryClient.invalidateQueries({
      predicate: ({ queryKey: [k] }) => k === 'inbox' || k === 'messages' || k === 'chat' || k === 'presence',
    })
  })

  ws.addEventListener('message', (event) => {
    if (event.data === 'pong') return void (answered = true)
    const parsed = v.safeParse(ServerFrame, JSON.parse(event.data))

    if (!parsed.success) return
    const f = parsed.output

    switch (f.t) {
      case 'ack':
      case 'msg':
        receive(queryClient, f.msg)
        break
      case 'error':
        if (f.cid) refused(queryClient, f.cid)
        break
      case 'read':
        applyRead(queryClient, f)
        break
      case 'typing':
        startTyping(f.chat, f.uid)
        break
      case 'presence':
        applyPresence(queryClient, f.uid, { online: f.online, lastSeen: f.lastSeen })
        break
    }
  })

  socket = ws

  return () => {
    for (const e of ['online', 'offline'] as const) window.removeEventListener(e, sync)
    clearInterval(beat)
    clearTimeout(reopen)
    ws.close()
    socket = null
  }
}

function receive(queryClient: QueryClient, msg: Message) {
  const { queryKey } = messagesQuery(msg.chat)
  const held = queryClient.getQueryData(queryKey)
  upsertMessages(queryClient, msg.chat, [msg])
  // Stored, so no longer pending; this socket's own copy can beat the ack. saveMessages clears it from IndexedDB.
  setOutbox(queryClient, (outbox) => outbox.filter((p) => p.cid !== msg.cid))
  void saveMessages(msg.chat, [msg])

  // Their message replaces the dots.
  if (msg.kind === 'text') stopTyping(msg.chat, msg.sender)

  // A group event changes who's in the chat, their roles or its name.
  if (msg.kind === 'system') void queryClient.invalidateQueries({ queryKey: chatQuery(msg.chat).queryKey })
  // A message past a gap shows right away; the gap is fetched now if the chat is on screen, or when it next opens.
  const hi = held && cursor(held)

  if (hi !== undefined && msg.seq > hi + 1) void queryClient.invalidateQueries({ queryKey })

  if (!bumpInbox(queryClient, msg, currentUid()!)) void queryClient.invalidateQueries({ queryKey: inboxQuery.queryKey })
}

// The last read sent per chat on this connection, so the same one isn't sent on every render.
const readSent = new Map<string, number>()

/**
 * Tells the server the chat is read up to `seq`, and clears its unread count here at once. Skipped while offline:
 * reads aren't kept in the outbox, since the chat sends its read again when the socket reconnects.
 */
export function markRead(queryClient: QueryClient, chat: string, seq: number) {
  clearUnread(queryClient, chat)
  const item = queryClient.getQueryData<InboxItem[]>(inboxQuery.queryKey)?.find((i) => i.chatId === chat)

  if ((item && item.readSeq >= seq) || socket?.readyState !== WebSocket.OPEN || (readSent.get(chat) ?? 0) >= seq) return
  readSent.set(chat, seq)
  socket.send(JSON.stringify({ t: 'read', chat, seq } satisfies ClientFrame))
}

/** How often a typing event goes out while someone keeps typing. */
const TYPING_EVERY_MS = 3_000
const typedAt = new Map<string, number>()

/** Tells the chat you're typing, at most every 3 s. Ephemeral: dropped while offline, never in the outbox. */
export function sendTyping(chat: string) {
  const now = Date.now()

  if (socket?.readyState !== WebSocket.OPEN || now - (typedAt.get(chat) ?? 0) < TYPING_EVERY_MS) return
  typedAt.set(chat, now)
  socket.send(JSON.stringify({ t: 'typing', chat } satisfies ClientFrame))
}

/** Sends text, photos or both. */
export function sendMessage(
  queryClient: QueryClient,
  chat: string,
  sender: string,
  body: string,
  replyTo?: LocalMessage,
  photos: Upload[] = []
) {
  send(queryClient, chat, sender, { body, replyTo, photos })
}

/** Sends a voice message, which goes on its own. */
export function sendVoice(
  queryClient: QueryClient,
  chat: string,
  sender: string,
  recording: Recording,
  replyTo?: LocalMessage
) {
  send(queryClient, chat, sender, { body: '', replyTo, photos: [], recording })
}

/**
 * Sends a message optimistically. It goes to the outbox first, photos or recording included, so it survives a reload
 * or going offline.
 */
function send(
  queryClient: QueryClient,
  chat: string,
  sender: string,
  {
    body,
    replyTo,
    photos,
    recording,
  }: { body: string; replyTo?: LocalMessage; photos: Upload[]; recording?: Recording }
) {
  const cid = ulid()
  // The message ends this round of typing; the next keystroke announces the next one at once.
  typedAt.delete(chat)

  const reply = replyTo?.seq
    ? { seq: replyTo.seq, sender: replyTo.sender, body: previewText(replyTo).slice(0, 200) }
    : null

  const images = photos.map(({ key, w, h }) => ({ key, w, h }))
  const voice = recording ? { key: recording.key, ms: recording.ms, peaks: recording.peaks } : null
  const files = recording ? [recording] : photos

  const local: LocalMessage = {
    chat,
    cid,
    sender,
    body,
    reply,
    seq: null,
    ts: Date.now(),
    kind: 'text',
    target: null,
    edited: null,
    deleted: false,
    reactions: {},
    images,
    voice,
    link: null,
    rev: 0,
  }

  enqueue(queryClient, {
    t: 'send',
    chat,
    cid,
    body,
    reply: reply?.seq,
    local,
    ...(photos.length && { images }),
    ...(voice && { voice }),
    ...(files.length && { files }),
  })
}

/** Edits, deletes or reacts to a message: shown at once, sent through the outbox like a message. */
export function patchMessage(
  queryClient: QueryClient,
  uid: string,
  target: LocalMessage,
  change: { t: 'edit'; body: string } | { t: 'delete' } | { t: 'react'; emoji: string | null }
) {
  if (target.seq === null) return
  const pending: Patch = { ...change, cid: ulid(), chat: target.chat, seq: target.seq }

  if ('refused' in applyPatch(target, pending, uid, Date.now())) return
  enqueue(queryClient, pending)
}

const pendingFor = (queryClient: QueryClient, cid: string) =>
  queryClient.getQueryData<Pending[]>(outboxQuery.queryKey)?.find((p) => p.cid === cid)

/** Sends a message the server refused once more. */
export function retryMessage(queryClient: QueryClient, message: LocalMessage) {
  const pending = pendingFor(queryClient, message.cid)

  if (pending) enqueue(queryClient, { ...pending, failed: false })
}

/** Drops a message that was never sent. */
export function discardMessage(queryClient: QueryClient, message: LocalMessage) {
  dequeue(queryClient, message.cid)
}

/**
 * The server refused a frame for good. A message stays, marked "Not sent", for Retry or Delete. A change is dropped,
 * which shows the message at its last confirmed state again.
 */
function refused(queryClient: QueryClient, cid: string) {
  const pending = pendingFor(queryClient, cid)

  if (pending?.t === 'send') enqueue(queryClient, { ...pending, failed: true }, false)
  else if (pending) dequeue(queryClient, cid)
}
