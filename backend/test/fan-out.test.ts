// ChatDO fan-out in the Workers runtime: a member that can't be reached gets every entry later, in order, even if
// the chat object is evicted in between (`pnpm -C backend test`).
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it, vi } from 'vitest'

import type { ChatDO } from '../src/durable-objects/chat'
import type { UserDO } from '../src/durable-objects/user'
import { Window } from '../src/limits'
import type { GroupEvent, Message } from '../src/protocol'

const chat = env.CHAT.get(env.CHAT.idFromName('fanout'))
const user = (uid: string) => env.USER.get(env.USER.idFromName(uid))
const send = (n: number) => ({ t: 'send', cid: `c${n}`, chat: 'fanout', body: `hi ${n}` }) as const

it('delivers to a member that was unreachable, after the chat restarts', async () => {
  await runInDurableObject(chat, async (instance: ChatDO, state) => {
    instance.init(['a', 'b'])

    // Every UserDO is down: the writes are stored and acked, but fan-out fails.
    const down = {
      idFromName: (name: string) => env.USER.idFromName(name),
      get: () => ({ deliver: () => Promise.reject(new Error('down')) }),
    }

    Object.assign(instance, { env: { ...env, USER: down } })

    for (const n of [1, 2, 3]) expect(instance.write('a', send(n))).toMatchObject({ seq: n })

    // The writes started a pass; let it fail, then fail twice more.
    while (instance.fanning) await new Promise((r) => setTimeout(r))
    await instance.fanOut()
    await instance.fanOut()
    // Each failed pass waits longer before the next try.
    expect((await state.storage.getAlarm())! - Date.now()).toBeGreaterThan(5_000)
    expect(state.storage.sql.exec('SELECT user_id, seq FROM delivery ORDER BY user_id').toArray()).toEqual([
      { user_id: 'a', seq: 0 },
      { user_id: 'b', seq: 0 },
    ])
  })

  // An eviction or a deploy drops everything in memory; the stored alarm finishes the job with the UserDOs back.
  await evictDurableObject(chat)
  expect(await runDurableObjectAlarm(chat)).toBe(true)

  for (const uid of ['a', 'b']) {
    const [row] = await user(uid).inbox()
    expect(row).toMatchObject({ chat_id: 'fanout', last_seq: 3 })
    expect(JSON.parse(row.preview!)).toMatchObject({ seq: 3, body: 'hi 3' })
  }

  expect(await runDurableObjectAlarm(chat)).toBe(false)
})

it('skips a closing socket, so the devices after it still get the entry', async () => {
  await runInDurableObject(user('closing'), async (instance: UserDO, state) => {
    const closing = new WebSocketPair()
    const open = new WebSocketPair()
    state.acceptWebSocket(closing[1])
    state.acceptWebSocket(open[1])
    closing[1].close(1011, 'Try again')
    const got: string[] = []
    open[0].accept()
    open[0].addEventListener('message', (e) => void got.push(String(e.data)))

    const entry: Message = {
      chat: 'fanout',
      seq: 1,
      cid: 'c',
      sender: 'a',
      ts: 1,
      kind: 'text',
      body: 'hi',
      reply: null,
      target: null,
      edited: null,
      deleted: false,
      reactions: {},
      images: [],
      voice: null,
      link: null,
      rev: 1,
    }

    instance.deliver([entry], { kind: 'dm', peer: 'a' })
    await vi.waitFor(() => expect(got).toHaveLength(1))
  })
})

it('closes a socket over the frame limit instead of refusing, so its outbox replays', async () => {
  await runInDurableObject(user('burst'), async (instance: UserDO, state) => {
    const { 0: client, 1: server } = new WebSocketPair()
    state.acceptWebSocket(server)
    const got: string[] = []
    client.accept()
    client.addEventListener('message', (e) => void got.push(String(e.data)))
    Object.assign(instance, { env: { ...env, BETTER_AUTH_URL: 'https://bubbles.test' } })
    instance.frames = new Window({ limit: 0, period: 60_000 })

    await instance.handle(
      server,
      JSON.stringify({ t: 'send', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ1', chat: '01jax9zzzzzzzzzzzzzzzzzzz1', body: 'hi' })
    )

    expect(server.readyState).not.toBe(WebSocket.OPEN)
    expect(got).toEqual([])
  })
})

// Members behind by the same range are sent from one read of the log, but each still gets it as they may see it.
it('trims a change to earlier history per member when members share one read', async () => {
  const group = env.CHAT.get(env.CHAT.idFromName('fanout-trim'))
  const p = (id: string) => ({ id, name: id })

  await runInDurableObject(group, async (instance: ChatDO, state) => {
    const got = new Map<string, Message[]>()

    // Nobody is reachable while the log grows, so every member is behind from the start.
    const stub = (up: boolean) => ({
      idFromName: (name: string) => env.USER.idFromName(name),
      get: (id: DurableObjectId) => ({
        push: () => Promise.resolve(),
        deliver: (entries: Message[]) => {
          if (!up) return Promise.reject(new Error('down'))
          got.set(String(id), entries)

          return Promise.resolve()
        },
      }),
    })

    Object.assign(instance, { env: { ...env, USER: stub(false) } })
    instance.create('a', 'Trim', [p('a'), p('b')])
    instance.write('a', { t: 'send', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ1', chat: 'fanout-trim', body: 'secret' }) // 3
    instance.manage('a', p('a'), { t: 'add', users: [p('d')] }) // 4: d starts here
    instance.write('a', { t: 'react', cid: '01JAX9ZZZZZZZZZZZZZZZZZZZ2', chat: 'fanout-trim', seq: 3, emoji: '🔥' }) // 5

    while (instance.fanning) await new Promise((r) => setTimeout(r))

    // a and d both stand at 3, so both read the same range; d joined at 4, so the change to entry 3 must lose its text.
    state.storage.sql.exec("UPDATE delivery SET seq = 3 WHERE user_id IN ('a', 'd')")
    Object.assign(instance, { env: { ...env, USER: stub(true) } })
    await instance.fanOut()

    const body = (uid: string) => got.get(String(env.USER.idFromName(uid)))?.map((m) => [m.seq, m.body]) ?? []

    expect(body('a')).toEqual([
      [4, expect.any(String)],
      [5, 'secret'],
    ])
    expect(body('d')).toEqual([
      [4, expect.any(String)],
      [5, ''],
    ])
  })
})

// Delivering a batch writes the inbox once; it must end up exactly where delivering the entries one by one does.
it('delivers a batch of entries to the inbox as one at a time would', async () => {
  const person = (id: string) => ({ id, name: id })

  const empty = {
    chat: 'batch',
    reply: null,
    edited: null,
    deleted: false,
    reactions: {},
    images: [],
    voice: null,
    link: null,
  }

  const entries = (me: string): Message[] => {
    const system = (seq: number, event: GroupEvent): Message => ({
      ...empty,
      seq,
      cid: `s${seq}`,
      ts: seq * 10,
      rev: seq,
      sender: 'a',
      kind: 'system',
      target: null,
      body: JSON.stringify(event),
    })

    const text = (seq: number, sender: string, body: string): Message => ({
      ...empty,
      seq,
      cid: `t${seq}`,
      ts: seq * 10,
      rev: seq,
      sender,
      kind: 'text',
      target: null,
      body,
    })

    return [
      system(1, { t: 'created', by: person('a'), name: 'Club' }),
      text(2, 'a', 'hello'),
      text(3, 'a', 'again'),
      { ...text(4, 'a', 'again!'), kind: 'patch', target: 3, edited: 40 },
      system(5, { t: 'renamed', by: person('a'), name: 'Club 2' }),
      text(6, me, 'mine'),
      text(7, 'a', 'later'),
      system(8, { t: 'renamed', by: person('a'), name: 'Club 3' }),
      system(9, { t: 'left', by: person(me) }),
      // A change to an older message: the chat doesn't move up for it, and the preview stays on the entry before.
      { ...text(10, 'a', 'later!'), kind: 'patch', target: 7, edited: 100 },
    ]
  }

  const kind = { kind: 'group' } as const

  // The user's own id is in the last preview (they left), so it's blanked to compare users.
  const inbox = async (uid: string) =>
    (await user(uid).inbox()).map((r) => ({
      ...r,
      preview: r.preview?.replaceAll(uid, 'me'),
    }))

  // One call per entry, then the same entries again (a retried fan-out) change nothing.
  const single = user('batch-single')

  for (const e of entries('batch-single')) await single.deliver([e], kind)
  const settled = await inbox('batch-single')

  await single.deliver(entries('batch-single').slice(3), kind)
  // An old rename arriving late doesn't undo a newer one.
  await single.deliver([entries('batch-single')[4]], kind)
  expect(await inbox('batch-single')).toEqual(settled)

  // The whole run in one call, and the run split in two, give the same row.
  await user('batch-all').deliver(entries('batch-all'), kind)
  await user('batch-split').deliver(entries('batch-split').slice(0, 4), kind)
  await user('batch-split').deliver(entries('batch-split').slice(4), kind)

  expect(await inbox('batch-all')).toEqual(settled)
  expect(await inbox('batch-split')).toEqual(settled)
  // And the row is what the rules say: left after reading their own message, the last rename's name, and the patch not moving the chat up.
  expect(settled).toMatchObject([{ kind: 'group', name: 'Club 3', active: 0, last_seq: 10, unread: 1, updated_at: 90 }])

  // Every device gets each entry as its own frame, in order.
  await runInDurableObject(user('batch-live'), async (instance: UserDO, state) => {
    const { 0: client, 1: server } = new WebSocketPair()
    state.acceptWebSocket(server)
    const got: number[] = []
    client.accept()
    client.addEventListener('message', (e) => void got.push(JSON.parse(String(e.data)).msg.seq))

    instance.deliver(entries('batch-live'), kind)
    await vi.waitFor(() => expect(got).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
  })
})
