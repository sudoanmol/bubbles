// Password sign-up doesn't prove an email, so whoever signs up with someone's address first can't lock them out of
// Google or keep access once they claim it (`pnpm -C backend test`).
import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { expect, it } from 'vitest'

import { auth } from '../src/auth'
import { userDO } from '../src/env'

it('lets Google claim an address from an unverified password account', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const email = 'owner@example.test'
  const password = 'squatter-password'
  const { user } = await auth.api.signUpEmail({ body: { email, password, name: 'Squatter' } })
  expect(await auth.api.signInEmail({ body: { email, password } })).toBeTruthy()
  // A socket the squatter already has open: it outlives the session that opened it.
  const socket = (await userDO(env, user.id).fetch('http://do/', { headers: { Upgrade: 'websocket' } })).webSocket!
  socket.accept()
  const closed = new Promise((resolve) => socket.addEventListener('close', resolve))

  const ctx = await auth.$context
  await ctx.internalAdapter.linkAccount({ userId: user.id, providerId: 'google', accountId: 'google-owner' })

  await expect(auth.api.signInEmail({ body: { email, password } })).rejects.toThrow()
  const sessions = await env.DB.prepare('SELECT id FROM session WHERE user_id = ?').bind(user.id).all()
  expect(sessions.results).toEqual([])
  await closed
})
