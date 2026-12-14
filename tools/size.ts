// Prints the JS a browser fetches on a first load of `/c/$chatId`, gzipped and raw, plus the CSS.
// Reads the frontend's production build (`pnpm build` first): the entry chunk, the route chunks of the `_app` layout
// and the chat, and everything they import statically. Dynamic imports (dialogs, pickers) don't count.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'

type Chunk = { file: string; imports?: string[]; css?: string[] }

const dist = join(import.meta.dirname, '../frontend/dist/client')
const manifest: Record<string, Chunk> = JSON.parse(readFileSync(join(dist, '.vite/manifest.json'), 'utf8'))

const roots = [
  'index.html',
  'src/routes/_app.tsx?tsr-split=component',
  'src/routes/_app/c/$chatId.tsx?tsr-split=component',
]

const js = new Set<string>()
const css = new Set<string>()

const visit = (key: string) => {
  const chunk = manifest[key]

  if (!chunk) throw new Error(`${key} is not in the build manifest`)

  if (js.has(chunk.file)) return
  js.add(chunk.file)

  for (const file of chunk.css ?? []) css.add(file)

  for (const next of chunk.imports ?? []) visit(next)
}

for (const root of roots) visit(root)

const measure = (files: Set<string>) => {
  const rows = [...files].map((file) => {
    const bytes = readFileSync(join(dist, file))

    return { file, raw: bytes.length, gzip: gzipSync(bytes).length }
  })

  return rows.toSorted((a, b) => b.gzip - a.gzip)
}

// KB here is 1024 bytes, as in the budget in AGENTS.md.
const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`.padStart(9)

const total = (rows: { raw: number; gzip: number }[], label: string) => {
  const gzip = rows.reduce((s, r) => s + r.gzip, 0)
  const raw = rows.reduce((s, r) => s + r.raw, 0)
  console.log(`${kb(gzip)} gzip ${kb(raw)} raw  ${label}`)
}

const jsRows = measure(js)

for (const r of jsRows) console.log(`${kb(r.gzip)} gzip ${kb(r.raw)} raw  ${r.file}`)

console.log()

total(jsRows, 'JS, first load of /c/$chatId (budget 175 KB gzip)')

total(measure(css), 'CSS')
