// Groups: removal cuts delivery at the entry that says so, a group always keeps an admin, and someone added back
// doesn't receive what was said while they were out.
import { runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'

import type { ChatDO, GroupOp } from '../src/durable-objects/chat'

const chat = env.CHAT.get(env.CHAT.idFromName('group'))
const user = (uid: string) => env.USER.get(env.USER.idFromName(uid))
const p = (id: string) => ({ id, name: id.toUpperCase() })
const row = async (uid: string) => (await user(uid).inbox()).find((r) => r.chat_id === 'group')

/** Runs `fn` in the chat and waits for its fan-out to finish. */
const inChat = <T>(fn: (c: ChatDO) => T) =>
  runInDurableObject(chat, async (instance: ChatDO) => {
    const out = fn(instance)

    while (instance.fanning) await new Promise((r) => setTimeout(r))

    return out
  })

const send = (uid: string, cid: string) => inChat((c) => c.write(uid, { t: 'send', cid, chat: 'group', body: cid }))
const manage = (uid: string, op: GroupOp) => inChat((c) => c.manage(uid, p(uid), op))

it('runs a group: removal, admins, leaving and coming back', async () => {
  await inChat((c) => c.create('a', 'Climbers', [p('a'), p('b'), p('c')]))
  expect(await row('b')).toMatchObject({ kind: 'group', name: 'Climbers', active: 1, last_seq: 2 })

  // Only admins remove people.
  expect(await manage('b', { t: 'remove', user: p('c') })).toEqual({ refused: 'Only admins can do that' })
  await manage('a', { t: 'remove', user: p('c') })
  await send('a', 'after')
  // c got the entry removing them (seq 3), and nothing after it, live or from history.
  expect(await row('c')).toMatchObject({ last_seq: 3, active: 0 })
  expect((await inChat((c) => c.messages('c')))?.map((m) => m.seq)).toEqual([1, 2, 3])
  expect(await inChat((c) => c.write('c', { t: 'send', cid: 'c1', chat: 'group', body: 'hi' }))).toEqual({
    refused: 'Not a member of this chat',
  })
  // Reading to the end clears their unread count: what was said after they left isn't theirs to read.
  await user('c').read('group', 99)
  expect(await row('c')).toMatchObject({ read_seq: 3, unread: 0 })

  // The only admin can't leave without handing over, and the successor becomes admin as they go.
  expect(await manage('a', { t: 'leave' })).toEqual({ refused: 'Choose a new admin first' })
  await manage('a', { t: 'leave', successor: p('b') })
  expect((await chat.members('b'))?.find((m) => m.user_id === 'b')?.role).toBe('admin')
  expect(await row('a')).toMatchObject({ active: 0 })

  // c comes back: from the entry adding them, not the messages in between.
  await send('b', 'while-c-was-out')
  await manage('b', { t: 'add', users: [p('c')] })
  await send('b', 'welcome')
  const cRow = await row('c')
  expect(cRow).toMatchObject({ active: 1, unread: 1 })
  expect(JSON.parse(cRow!.preview!).body).toBe('welcome')
})

const cid = (n: number) => `01JAX9ZZZZZZZZZZZZZZZZZZ${String(n).padStart(2, '0')}`
const chatB = env.CHAT.get(env.CHAT.idFromName('group-b'))

const inB = <T>(fn: (c: ChatDO) => T) =>
  runInDurableObject(chatB, async (instance: ChatDO) => {
    const out = fn(instance)

    while (instance.fanning) await new Promise((r) => setTimeout(r))

    return out
  })

const say = (uid: string, n: number) =>
  inB((c) => c.write(uid, { t: 'send', cid: cid(n), chat: 'group-b', body: `m${n}` }))

const seqs = (uid: string, after?: number) =>
  inB((c) => c.messages(uid, after === undefined ? {} : { after })?.map((m) => m.seq))

it('shows someone added only what comes after the entry adding them', async () => {
  await inB((c) => c.create('a', 'Secrets', [p('a'), p('b')]))
  await say('a', 1) // seq 3

  // Someone new starts at the entry adding them, however they ask.
  await inB((c) => c.manage('a', p('a'), { t: 'add', users: [p('d')] })) // seq 4
  expect(await seqs('d')).toEqual([4])
  expect(await seqs('d', 0)).toEqual([4])
  expect(await inB((c) => c.messages('d', { before: 4 }))).toEqual([])

  // Nor can they get at earlier text by quoting or changing it, which would send it back to them.
  expect(await inB((c) => c.write('d', { t: 'send', cid: cid(2), chat: 'group-b', body: 'x', reply: 3 }))).toEqual({
    refused: 'That message is gone',
  })
  expect(await inB((c) => c.write('d', { t: 'react', cid: cid(3), chat: 'group-b', seq: 3, emoji: '🔥' }))).toEqual({
    refused: 'That message is gone',
  })

  // Someone else's change to an earlier message reaches them without that message's text, and keeps the run unbroken.
  await inB((c) => c.write('a', { t: 'react', cid: cid(4), chat: 'group-b', seq: 3, emoji: '🔥' })) // seq 5
  const log = await inB((c) => c.messages('d'))
  expect(log?.map((m) => [m.seq, m.body])).toMatchObject([
    [4, expect.any(String)],
    [5, ''],
  ])
  expect(JSON.parse((await user('d').inbox()).find((r) => r.chat_id === 'group-b')!.preview!).seq).toBe(4)

  // What they can't read doesn't count as unread.
  expect(await inB((c) => c.markRead('d', 4))).toMatchObject({ unread: 0 })
  expect(await inB((c) => c.markRead('b', 3))).toMatchObject({ unread: 0 })

  // Removed and added back: what was said in between stays out of reach.
  await inB((c) => c.manage('a', p('a'), { t: 'remove', user: p('b') })) // seq 6
  await say('a', 5) // seq 7
  await inB((c) => c.manage('a', p('a'), { t: 'add', users: [p('b')] })) // seq 8
  expect(await seqs('b', 6)).toEqual([8])
})

it('shows someone out of a group how it was when they went', async () => {
  // d was removed before these, so they see none of them.
  await inB((c) => c.manage('a', p('a'), { t: 'remove', user: p('d') }))
  const out = (await chatB.members('d'))!.find((m) => m.user_id === 'd')!.left_seq!
  await inB((c) => c.manage('a', p('a'), { t: 'rename', name: 'Later name' }))
  await inB((c) => c.manage('a', p('a'), { t: 'add', users: [p('e')] }))
  await say('a', 6)
  await inB((c) => c.markRead('a', 99))

  const seen = await inB((c) => c.info('d'))!
  expect(seen?.group).toEqual({ name: 'Secrets', deleted: false })
  expect(seen?.members.map((m) => m.user_id)).not.toContain('e')
  expect(seen?.members.find((m) => m.user_id === 'a')?.read_seq).toBeLessThanOrEqual(out)

  // Those still in it see all of it.
  const inside = await inB((c) => c.info('a'))
  expect(inside?.group?.name).toBe('Later name')
  expect(inside?.members.map((m) => m.user_id)).toContain('e')

  // b was in when d went. Out and back since, b's row now starts later, but d still sees them as they were.
  await inB((c) => c.manage('a', p('a'), { t: 'remove', user: p('b') }))
  await inB((c) => c.manage('a', p('a'), { t: 'add', users: [p('b')] }))
  const later = await inB((c) => c.info('d'))
  expect(later?.members.find((m) => m.user_id === 'b')).toMatchObject({ left_seq: null, left_by: null })
  expect(later?.members.map((m) => m.user_id)).not.toContain('e')
})
