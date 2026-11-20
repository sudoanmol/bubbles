<div align="center">

# Bubbles

**Real-time chat built entirely on Cloudflare Workers, Durable Objects, D1, and R2.**

[![CI](https://github.com/sudoanmol/bubbles/actions/workflows/deploy.yml/badge.svg)](https://github.com/sudoanmol/bubbles/actions/workflows/deploy.yml)
[![Live](https://img.shields.io/badge/live-bubbles.sudoanmol.workers.dev-2e5bff)](https://bubbles.sudoanmol.workers.dev)
![Cloudflare Workers](https://img.shields.io/badge/platform-Cloudflare%20Workers-f38020)

</div>

```sh
git clone git@github.com:sudoanmol/bubbles.git && cd bubbles
pnpm install && cp .env.example .env && pnpm dev
```

---

## How it works

Each chat is a Durable Object, each user is a Durable Object, and each device keeps one WebSocket open. The browser stores a full local copy in IndexedDB, so the app opens from cache before the network responds and keeps working offline.

- **One actor per chat.** `ChatDO` handles one request at a time, giving every chat a strict, monotonic `seq` without locks or Redis.
- **One WebSocket per device.** `UserDO` holds all sockets for a user and stores their inbox in local SQLite. Opening the app loads the chat list in one Durable Object read.
- **Private API, zero CORS.** The public `bubbles` Worker serves static SPA assets first and forwards `/api/*` to the private `bubbles-api` Worker over a service binding. `bubbles-api` has no public URL.
- **Local-first client.** Every outgoing message gets a client ULID (`cid`) and lands in an IndexedDB outbox before hitting the socket. Reconnects replay the outbox in write order, and `ChatDO` deduplicates on `cid`.
- **Gap repair covers everything.** Edits, deletes, reactions, link cards, and group changes are log entries with their own `seq`. Reconnecting fetches entries past the client's unbroken cursor.
- **Browser primitives over libraries.** Voice messages use `MediaRecorder`, local storage uses IndexedDB, and media uploads go directly through the Worker to R2 with immutable caching.

## Features

- Direct messages and group chats with admin roles, renaming, member management, and history boundaries for new or removed members
- Replies, edits (15-minute window), deletes for everyone (including R2 media cleanup), and emoji reactions
- Full-quality photo uploads and voice messages with client-measured 48-bar waveforms and HTTP byte-range seeking
- Server-side Open Graph link cards with images copied into R2 so viewers never contact external hosts
- Read receipts and unread counts synced across all devices through `UserDO`
- Typing indicators, online presence with WebSocket hibernation heartbeats, and Durable Object rate limits
- User profiles with editable name, username, photo, and deterministic generated avatars
- Light, dark, and system themes
- Offline sending and gap-free catch-up across disconnects and deploys

Planned next: full-text search (FTS5), PWA and web push notifications, per-chat mute, and 1:1 WebRTC calls. See [Roadmap](#roadmap).

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/architecture-light.png" />
  <img alt="Bubbles Cloudflare architecture showing Browser, public Worker, private API Worker, Durable Objects, D1, and R2" src="docs/diagrams/architecture-light.png" />
</picture>

_Editable diagram: [`docs/diagrams/architecture.excalidraw`](docs/diagrams/architecture.excalidraw)._

| Layer       | Location                              | Responsibility                                                                                                      |
| ----------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Client      | `frontend/src/lib/`                   | Renders from IndexedDB first, queues frames in the outbox, and replays on reconnect                                 |
| Edge Worker | `frontend/src/worker.ts`              | Serves static SPA assets before code runs and forwards `/api/*` over the `API` service binding                      |
| API Worker  | `backend/src/routes/`                 | Resource-scoped Hono routers for auth, sessions, chats, DMs, media, and WebSocket upgrades                          |
| `UserDO`    | `backend/src/durable-objects/user.ts` | Holds hibernating WebSockets, inbox previews, unread counts, presence watchers, and per-user rate limits            |
| `ChatDO`    | `backend/src/durable-objects/chat.ts` | Single source of truth per chat: assigns `seq`, deduplicates `cid`, stores the log, and fans out with alarm retries |
| Storage     | D1, R2, DO SQLite                     | D1 for users and auth only; R2 for photos, voice notes, and cached link cards; DO SQLite for chat logs and inboxes  |

### Message delivery

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/delivery-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/diagrams/delivery-light.png" />
  <img alt="Message delivery sequence from Client through sender UserDO and ChatDO to each member UserDO" src="docs/diagrams/delivery-light.png" />
</picture>

_Editable diagram: [`docs/diagrams/delivery.excalidraw`](docs/diagrams/delivery.excalidraw)._

- **Exactly once, in order.** The client writes each frame to IndexedDB before sending. `ChatDO` ignores duplicate `cid` values on retry and tracks per-member delivery cursors with Durable Object alarms so fan-out survives failures and deploys.
- **Unified log model.** Patches (edits, deletes, reactions, unfurled link cards) and group events carry their own `seq`, so the same cursor sync brings every device to the same state.

Full protocol rules and schema details live in [AGENTS.md](AGENTS.md).

## Stack

| Layer         | Choice                                                                                     |
| ------------- | ------------------------------------------------------------------------------------------ |
| Frontend      | React 19 (React Compiler), TanStack Router (SPA), Tailwind v4, shadcn on Base UI           |
| Client state  | TanStack Query written through to IndexedDB via `idb`                                      |
| WebSocket     | `partysocket` with reconnect backoff                                                       |
| Backend API   | Hono on Cloudflare Workers                                                                 |
| Wire protocol | Shared Valibot schemas and pure state rules in `backend/src/protocol.ts`                   |
| Auth          | Better Auth on D1 via Drizzle ORM (email/username + password, Google OAuth)                |
| Storage       | Durable Object SQLite, Cloudflare D1, Cloudflare R2                                        |
| Tooling       | pnpm, oxlint, oxfmt, Knip, husky + lint-staged, Vitest (`@cloudflare/vitest-pool-workers`) |

## Local setup

Requires **Node.js 24** and **pnpm 11**. No Cloudflare account is needed locally because Wrangler emulates D1, R2, and Durable Objects on your machine.

```sh
git clone git@github.com:sudoanmol/bubbles.git
cd bubbles
pnpm install
cp .env.example .env
pnpm dev
```

The frontend runs on [http://localhost:3100](http://localhost:3100) and the API Worker on `:8790`. `pnpm dev` applies pending local D1 migrations automatically on start.

<details>
<summary>Environment variables (.env)</summary>

- `BETTER_AUTH_SECRET`: required. Generate one with `openssl rand -base64 32`.
- `BETTER_AUTH_URL`: keep as `http://localhost:3100` for local development.
- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`: optional, needed only for Google sign-in. Create a Web OAuth client in Google Cloud Console with redirect URI `http://localhost:3100/api/auth/callback/google`.

</details>

> [!TIP]
> To test two accounts side by side locally, open `http://localhost:3100/api/dev/login/<username>` in a second browser profile. That route is gated on a localhost `BETTER_AUTH_URL` and is disabled in production.

### Commands

| Command          | What it does                                                                                                     |
| ---------------- | ---------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`       | Runs both Workers locally and applies pending D1 migrations                                                      |
| `pnpm test`      | Runs pure log/inbox rule tests, IndexedDB store tests, and Durable Object tests                                  |
| `pnpm chaos`     | Runs scripted clients against `pnpm dev`, dropping sockets and redeploying mid-run (`REDEPLOY=0` skips redeploy) |
| `pnpm typecheck` | Runs TypeScript across `backend`, `frontend`, and `tests`                                                        |
| `pnpm lint`      | Runs oxlint (including local anti-slop rules)                                                                    |
| `pnpm fmt`       | Formats code with oxfmt (`pnpm fmt:check` in CI)                                                                 |
| `pnpm knip`      | Checks for unused files, exports, and dependencies                                                               |
| `pnpm build`     | Builds production bundles for both Workers                                                                       |

## Deployment

Production runs on Cloudflare Workers. Every push to `main` runs typecheck, lint, format check, Knip, tests, and build in GitHub Actions (`.github/workflows/deploy.yml`). When checks pass, CI applies remote D1 migrations, deploys `bubbles-api`, and then deploys `bubbles` (the frontend service binding depends on `bubbles-api`).

<details>
<summary>First-time manual deploy</summary>

1. Authenticate Wrangler:
   ```sh
   pnpm -C backend exec wrangler login
   ```
2. Create the D1 database and R2 bucket, then copy the database id into `backend/wrangler.jsonc`:
   ```sh
   cd backend
   pnpm exec wrangler d1 create bubbles
   pnpm exec wrangler r2 bucket create bubbles-chat
   ```
3. Set backend secrets from `backend/`:
   ```sh
   pnpm exec wrangler secret put BETTER_AUTH_SECRET
   pnpm exec wrangler secret put BETTER_AUTH_URL
   pnpm exec wrangler secret put GOOGLE_CLIENT_ID
   pnpm exec wrangler secret put GOOGLE_CLIENT_SECRET
   ```
4. Add `<production-origin>/api/auth/callback/google` as an authorized redirect URI on your Google OAuth client.
5. Deploy from the repository root:
   ```sh
   pnpm run deploy
   ```

</details>

<details>
<summary>Continuous deploys via GitHub Actions</summary>

1. Create a Cloudflare API token from the **Edit Cloudflare Workers** template and add **D1: Edit** and **Workers R2 Storage: Edit**.
2. Save the token and account id as repository secrets:
   ```sh
   gh secret set CLOUDFLARE_API_TOKEN
   pnpm -C backend exec wrangler whoami
   gh secret set CLOUDFLARE_ACCOUNT_ID --body <account-id>
   ```

Pull requests run all checks without deploying. Secrets set with `wrangler secret put` persist across deploys.

</details>

## Project layout

```
backend/
  src/
    index.ts                  Worker wiring, auth mount, session middleware, DO exports
    protocol.ts               Shared wire frames, Valibot schemas, and pure state rules
    auth.ts                   Better Auth setup and account-linking hooks
    limits.ts                 Sliding-window rate limits (UserDO and LimitDO)
    unfurl.ts                 Open Graph link cards and R2 image mirroring
    durable-objects/
      chat.ts                 ChatDO: ordered log, dedupe, groups, durable fan-out
      user.ts                 UserDO: hibernating sockets, inbox, presence, unread counts
    routes/                   Hono routers (ws, inbox, dms, chats, users, media, dev)
  test/                       Workers runtime tests for DOs, D1, media, auth, and limits
frontend/
  src/
    worker.ts                 Public edge Worker (static assets + /api/* service binding)
    routes/                   TanStack Router file routes (/login, /, /c/$chatId, /@$username)
    components/               Chat UI, composer, voice recorder/player, media viewer, dialogs
    lib/                      IndexedDB store, outbox/socket client, pure log merge, sync API
tests/
  rules.ts                    Log and inbox state transitions under arrival permutations
  store.ts                    IndexedDB persistence, revision guards, and multi-tab lifecycle
  chaos.ts                    End-to-end delivery chaos harness
docs/
  diagrams/                   Editable Excalidraw sources and light/dark PNG renders
```

## Roadmap

| Phase | Scope                                                                           | Status  |
| ----- | ------------------------------------------------------------------------------- | ------- |
| 0     | Workspace, Better Auth on D1, CI and deploy pipeline                            | Done    |
| 1     | Direct messages end to end                                                      | Done    |
| 2     | Local-first IndexedDB store, outbox replay, gap repair, chaos harness           | Done    |
| 3     | Groups, replies, edits, reactions, read receipts, typing, presence, rate limits | Done    |
| 4     | Photos, link cards, profiles, generated avatars, voice messages                 | Done    |
| 5     | Full-text search (FTS5), PWA, web push notifications, per-chat mute             | Planned |
| 6     | 1:1 voice and video calls over WebRTC                                           | Planned |
