// A chat's log as the client holds and shows it: pure rules, no storage or network, so they can be checked alone.
import { applyPatch, type ClientFrame, type Message, type Patch, type System, type Text } from 'backend/protocol'

import type { Media } from './upload'

/**
 * A message or group event as shown: `seq` is null until the server acks it, and `failed` once it refused it.
 * Only messages are ever pending; group events come from the server.
 */
export type LocalMessage = Omit<Text | System, 'seq'> & { seq: number | null; failed?: boolean }

/**
 * An outbox entry: a frame the server has not acked. A send keeps the message to show meanwhile, and its photos or
 * recording until they're uploaded.
 */
export type Pending = ((Extract<ClientFrame, { t: 'send' }> & { local: LocalMessage; files?: Media[] }) | Patch) & {
  failed?: boolean
}

/**
 * A chat's messages as shown: the server's log with this device's unsent frames on top, sends as pending messages and
 * changes applied in write order. Derived on every render, so a live entry or an ack never wipes out a change still
 * pending. Patches stay in the log (they keep the cursor's run unbroken) but are already folded into their messages.
 */
export function withPending(chat: string, log: Message[], outbox: Pending[], uid: string): LocalMessage[] {
  const acked = new Set(log.map((m) => m.cid))
  let out: LocalMessage[] = log.filter((m) => m.kind !== 'patch')

  for (const p of outbox) {
    if (p.chat !== chat || acked.has(p.cid)) continue

    if (p.t === 'send') out.push({ ...p.local, failed: p.failed })
    else
      out = out.map((m) => {
        if (m.seq !== p.seq) return m
        const next = applyPatch(m, p, uid, Date.now())

        return 'refused' in next ? m : { ...m, ...next }
      })
  }

  return out
}

/**
 * Each of `senders`' newest stored message, in one pass from the end: someone has read at least that far. Pending
 * messages and group events don't count.
 */
export function newestSent<M extends Pick<LocalMessage, 'kind' | 'seq' | 'sender'>>(messages: M[], senders: string[]) {
  const wanted = new Set(senders)
  const newest = new Map<string, M>()

  for (let i = messages.length - 1; i >= 0 && wanted.size; i--) {
    const m = messages[i]

    if (m.kind !== 'text' || m.seq === null || !wanted.delete(m.sender)) continue
    newest.set(m.sender, m)
  }

  return newest
}

/**
 * What to send again on connect, in write order: this tab's outbox, which still holds its frames if IndexedDB failed
 * to store them, plus what other tabs left unsent in IndexedDB. This tab's copy of a frame wins. A frame the server
 * refused waits for Retry.
 */
export function toReplay(stored: Pending[], held: Pending[]) {
  const byCid = new Map([...stored, ...held].map((p) => [p.cid, p]))

  return [...byCid.values()].filter((p) => !p.failed).sort((a, b) => (a.cid < b.cid ? -1 : 1))
}

/**
 * The end of the unbroken run of entries, starting from the oldest one held: what to sync after. Entries past a gap
 * (live ones that beat the repair) don't move it.
 */
export function cursor(messages: Message[]) {
  let hi: number | undefined

  for (const m of messages) {
    if (hi === undefined || m.seq === hi + 1) hi = m.seq
    else if (m.seq > hi + 1) break
  }

  return hi
}

/**
 * Merges log entries by `seq`. A copy of a message never replaces a newer one (higher `rev`). Every patch carries its
 * message's state after the change, so each message ends at the state of the newest entry about it, whichever
 * arrived first.
 */
export function merge(log: Message[], incoming: Message[]) {
  const bySeq = new Map(log.map((m) => [m.seq, m]))

  for (const m of incoming) {
    const held = bySeq.get(m.seq)

    if (!held || held.rev <= m.rev) bySeq.set(m.seq, m)
  }

  for (const p of bySeq.values()) {
    const target = p.kind === 'patch' ? bySeq.get(p.target) : undefined

    if (target && target.rev < p.seq) {
      const { body, reply, edited, deleted, reactions, images, voice, link } = p
      bySeq.set(target.seq, { ...target, body, reply, edited, deleted, reactions, images, voice, link, rev: p.seq })
    }
  }

  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}
