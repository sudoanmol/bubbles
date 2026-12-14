// User search treats what you type as text: `_` is a wildcard in LIKE, but here it's a character in a name
// (`pnpm -C backend test`).
import { applyD1Migrations } from 'cloudflare:test'
import { env } from 'cloudflare:workers'
import { Hono } from 'hono'
import { expect, it } from 'vitest'

import { auth } from '../src/auth'
import type { AppEnv } from '../src/env'
import type { Profile } from '../src/protocol'
import { users } from '../src/routes/users'

const app = new Hono<AppEnv>()
  .use((c, next) => {
    c.set('uid', 'someone-else')

    return next()
  })
  .route('/', users)

const search = async (q: string) =>
  (await (await app.request(`/?q=${encodeURIComponent(q)}`, {}, env)).json<Profile[]>()).map((p) => p.username)

it('matches an underscore as itself, in usernames and in names', async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS)
  const password = 'password-12345'
  await auth.api.signUpEmail({ body: { email: 'anna@example.test', password, name: 'Anna Lee', username: 'anna' } })
  await auth.api.signUpEmail({ body: { email: 'a_na@example.test', password, name: 'Zed', username: 'a_na' } })
  await auth.api.signUpEmail({ body: { email: 'zed@example.test', password, name: 'Zed Q', username: 'zedq' } })

  // Both start with "a" and have an "n" two letters on; only one has the underscore.
  expect(await search('a_n')).toEqual(['a_na'])
  expect(await search('ann')).toEqual(['anna'])
  // A word in the name that starts with the query, and each is matched as typed.
  expect(await search('lee')).toEqual(['anna'])
  expect(await search('zed')).toEqual(['a_na', 'zedq'])
  expect(await search('z_')).toEqual([])
  expect(await search('%')).toEqual([])
})
