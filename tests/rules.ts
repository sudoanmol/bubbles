// Checks the pure log rules every copy of a chat must agree on: `pnpm test`.
// Entries arrive twice, late, stale and out of order; the result must not depend on any of that.

import assert from 'node:assert/strict'

import {
  applyPatch,
  EDIT_WINDOW_MS,
  findLinks,
  nextGroup,
  nextPreview,
  nextRead,
  PEAKS,
  peaksOf,
  type Message,
  type GroupEvent,
  type ReadState,
  type Text,
} from '../backend/src/protocol.ts'
import { cursor, merge, newestSent, toReplay, withPending, type Pending } from '../frontend/src/lib/log.ts'
import { day } from '../frontend/src/lib/time.ts'

const chat = 'c'

const text = (seq: number, over: Partial<Text> = {}): Text => ({
  chat,
  seq,
  cid: `t${seq}`,
  sender: 'a',
  ts: seq,
  kind: 'text',
  body: `hi ${seq}`,
  reply: null,
  target: null,
  edited: null,
  deleted: false,
  reactions: {},
  images: [],
  voice: null,
  link: null,
  rev: seq,
  ...over,
})

const patch = (seq: number, target: number, state: Partial<Text>): Message => ({
  ...text(seq, { cid: `p${seq}`, ...state }),
  kind: 'patch',
  target,
})

function permutations<T>(xs: T[]): T[][] {
  if (xs.length <= 1) return [xs]

  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]))
}

// Message 1 is edited (seq 2), then reacted to (seq 3). The server's copy of message 1 is seen before the changes
// (rev 1), and sometimes after them too (rev 3). Every arrival order, one entry at a time, ends in the same state:
// without the fresh copy, only folding the patches into the stale one gets there.
const stale = [
  text(1),
  patch(2, 1, { body: 'edited', edited: 2 }),
  patch(3, 1, { body: 'edited', edited: 2, reactions: { b: '👍' } }),
]

const fresh = text(1, { body: 'edited', edited: 2, reactions: { b: '👍' }, rev: 3 })

for (const order of [...permutations(stale), ...permutations([...stale, fresh])]) {
  const log = order.reduce<Message[]>((held, m) => merge(held, [m]), [])
  assert.deepEqual(
    log.map((m) => [m.seq, m.body, m.reactions, m.rev]),
    [
      [1, 'edited', { b: '👍' }, 3],
      [2, 'edited', {}, 2],
      [3, 'edited', { b: '👍' }, 3],
    ],
    `order ${order.map((m) => `${m.cid}@${m.rev}`).join(' ')}`
  )
}

// The inbox preview: a newer message replaces it, an edit to it updates it, and nothing older or repeated undoes that.
const previewOf = (ms: Message[]) => ms.reduce(nextPreview, null)
const edited = { seq: 1, kind: 'text', sender: 'a', body: 'edited', deleted: false, rev: 2 }

assert.deepEqual(previewOf([text(1), patch(2, 1, { body: 'edited' })]), edited)

assert.deepEqual(
  previewOf([text(1), patch(2, 1, { body: 'edited' }), text(1), patch(2, 1, { body: 'edited' })]),
  edited
)

assert.deepEqual(previewOf([text(1), text(3), patch(2, 1, { body: 'edited' })]), {
  seq: 3,
  kind: 'text',
  sender: 'a',
  body: 'hi 3',
  deleted: false,
  rev: 3,
})

// Unsent changes stay on top of whatever the server confirms meanwhile: a delete still pending survives someone
// else's reaction, and a later edit survives the ack of an earlier one.
const uid = 'a'

const outbox: Pending[] = [
  { t: 'delete', chat, cid: 'x1', seq: 1 },
  { t: 'edit', chat, cid: 'x2', seq: 4, body: 'second' },
  {
    t: 'send',
    chat,
    cid: 'x3',
    body: 'new',
    local: { ...text(0, { cid: 'x3', body: 'new' }), seq: null },
  },
]

const confirmed = merge(
  // Message 4 was just sent, so it is still inside the edit window.
  [text(1), text(4, { ts: Date.now() })],
  [patch(5, 1, { reactions: { b: '🔥' } }), patch(6, 4, { body: 'first', edited: 6 })]
)

const shown = withPending(chat, confirmed, outbox, uid)

assert.deepEqual(
  shown.map((m) => [m.seq, m.deleted, m.body]),
  [
    [1, true, ''],
    [4, false, 'second'],
    [null, false, 'new'],
  ]
)

// Once acked, a send shows once: from the log, not again from the outbox.
assert.equal(withPending(chat, [text(7, { cid: 'x3' })], outbox, uid).filter((m) => m.cid === 'x3').length, 1)

// A reconnect replays what this tab holds even if IndexedDB never stored it, and what another tab left there, once
// each and in write order. A frame the server refused stays unsent.
const sending = (cid: string): Pending => ({
  t: 'send',
  chat,
  cid,
  body: cid,
  local: { ...text(0, { cid }), seq: null },
})

assert.deepEqual(
  toReplay([sending('01A'), sending('01C')], [{ ...sending('01C'), failed: true }, sending('01B')]).map((p) => p.cid),
  ['01A', '01B']
)

// The cursor stops at the first gap: entries past it (live ones that beat the repair) don't move it.
assert.equal(cursor([text(1), text(2), text(4)]), 2)

// Unread counts: a message from someone else counts once, however often it's delivered; patches never count; a
// message you send means you've read everything before it.
const readAfter = (ms: Message[], from: ReadState = { lastSeq: 0, readSeq: 0, unread: 0 }) =>
  ms.reduce((s, m) => nextRead(s, m, 'a'), from)

const fromB = [text(1, { sender: 'b' }), text(2, { sender: 'b' })]

assert.deepEqual(readAfter([...fromB, ...fromB, patch(3, 1, { body: 'x' })]), { lastSeq: 3, readSeq: 0, unread: 2 })

assert.deepEqual(readAfter([...fromB, text(3), fromB[0]]), { lastSeq: 3, readSeq: 3, unread: 0 })

// Read up to 1 already (a receipt beat the delivery): only 2 is unread.
assert.equal(readAfter(fromB, { lastSeq: 0, readSeq: 1, unread: 0 }).unread, 1)

// Someone has read at least up to their own newest stored message: not a group event they made, not one still
// pending, and not anyone else's. Someone with none has no entry.
const sent = newestSent(
  [
    text(1, { sender: 'b' }),
    text(2, { sender: 'c' }),
    text(3, { sender: 'b' }),
    { ...text(4, { sender: 'b' }), kind: 'system' },
    text(5, { sender: 'a' }),
    { ...text(6, { sender: 'c' }), seq: null },
  ],
  ['b', 'c', 'd']
)

assert.deepEqual([...sent].map(([id, m]) => [id, m.seq]).sort(), [
  ['b', 3],
  ['c', 2],
])

// Edits close 15 minutes after sending; deletes and reactions don't.
const edit = { t: 'edit', cid: 'e', chat, seq: 1, body: 'late' } as const

assert.equal('refused' in applyPatch(text(1), edit, 'a', 1 + EDIT_WINDOW_MS), false)

assert.deepEqual(applyPatch(text(1), edit, 'a', 2 + EDIT_WINDOW_MS), {
  refused: 'Messages can only be edited for 15 minutes',
})

assert.equal('refused' in applyPatch(text(1), { ...edit, t: 'delete' }, 'a', 2 + EDIT_WINDOW_MS), false)

// A group's name and your place in it follow its events: removal takes you out, being added back puts you in (with
// any rename you missed), and someone else leaving changes nothing for you. Group events never count as unread.
const event = (seq: number, e: GroupEvent): Message => ({ ...text(seq, { body: JSON.stringify(e) }), kind: 'system' })
const by = { id: 'b', name: 'Bo' }
const me = { id: 'a', name: 'Al' }

const events = [
  event(1, { t: 'created', by, name: 'Climbers' }),
  event(2, { t: 'renamed', by, name: 'Friday climbers' }),
  event(3, { t: 'removed', by, user: me }),
]

const groupAfter = (ms: Message[]) => ms.reduce((s, m) => nextGroup(s, m, 'a'), { name: '', active: true })

assert.deepEqual(groupAfter(events), { name: 'Friday climbers', active: false })

assert.deepEqual(
  groupAfter([
    event(3, { t: 'removed', by, user: me }),
    event(4, { t: 'added', by, users: [me], name: 'Friday climbers' }),
  ]),
  { name: 'Friday climbers', active: true }
)

assert.deepEqual(groupAfter([event(5, { t: 'left', by })]).active, true)

assert.equal(readAfter(events).unread, 0)

// Links: trailing punctuation stays out of the URL, and bare www. links open over https.
assert.deepEqual(
  findLinks('see https://x.com/a, then www.y.org/b.').map((l) => l.href),
  ['https://x.com/a', 'https://www.y.org/b']
)

// A message's card follows its text: an edit that changes the first link drops it (the server unfurls the new one),
// one that keeps it keeps it. Deleting drops the photos and the card.
const card = { url: 'https://x.com', site: 'x.com', title: 'X', description: null, image: null }
const linked = text(1, { body: 'https://x.com', link: card, images: [{ key: 'a/1', w: 1, h: 1 }] })

const stateAfter = (p: Parameters<typeof applyPatch>[1]) => {
  const next = applyPatch(linked, p, 'a', 2)
  assert.ok(!('refused' in next))

  return next
}

assert.equal(stateAfter({ ...edit, body: 'https://x.com wow' }).link, card)

assert.equal(stateAfter({ ...edit, body: 'https://z.com' }).link, null)

const gone = stateAfter({ ...edit, t: 'delete' })

assert.deepEqual([gone.images, gone.link], [[], null])

// The card arrives as a patch after the message; folding it in keeps it, whichever copy arrived first.
const carded = patch(2, 1, { body: 'https://x.com', link: card })

for (const order of permutations([text(1, { body: 'https://x.com' }), carded]))
  assert.equal(order.reduce<Message[]>((log, m) => merge(log, [m]), [])[0].link, card)

// A waveform is always one the server accepts (PEAKS whole numbers from 0 to 100), however long the recording.
for (const levels of [[], [0], [0.2], [0, 0, 0], Array.from({ length: 3000 }, (_, i) => (i % 7) / 7), [0.5, 1]]) {
  const peaks = peaksOf(levels)
  assert.equal(peaks.length, PEAKS)
  assert.ok(peaks.every((p) => Number.isInteger(p) && p >= 0 && p <= 100))
}

assert.equal(Math.max(...peaksOf([0.1, 0.3])), 100)

// A voice message can't be edited, and deleting one takes its recording with it.
const note = text(1, {
  body: '',
  voice: { key: 'a/01JAX9ZZZZZZZZZZZZZZZZZZZ1', ms: 1000, peaks: peaksOf([1]) },
})

assert.ok('refused' in applyPatch(note, { t: 'edit', cid: 'e', chat, seq: 1, body: 'x' }, 'a', 1))

assert.deepEqual(applyPatch(note, { t: 'delete', cid: 'd', chat, seq: 1 }, 'a', 1), {
  body: '',
  reply: null,
  edited: null,
  deleted: true,
  reactions: {},
  images: [],
  voice: null,
  link: null,
})

// Calendar days (time separators, Today/Yesterday) count a 23- or 25-hour DST day as one day.
process.env.TZ = 'America/New_York'

const at = (local: string) => new Date(local).getTime()

assert.equal(day(at('2026-03-09T00:30')) - day(at('2026-03-07T23:30')), 2)

assert.equal(day(at('2026-11-02T00:10')) - day(at('2026-11-01T23:50')), 1)

assert.equal(day(at('2026-11-01T23:59')), day(at('2026-11-01T00:01')))

console.log('PASS: log rules')
