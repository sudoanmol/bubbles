import { cloudflare } from '@cloudflare/vite-plugin'
import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import viteReact, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  resolve: { tsconfigPaths: true },
  server: { port: 3100, strictPort: true },
  // `pnpm size` reads the manifest to measure the JS a first load of a chat fetches.
  build: { manifest: true },
  plugins: [
    cloudflare(),
    tailwindcss(),
    tanstackRouter({ target: 'react', autoCodeSplitting: true }),
    viteReact(),
    // React Compiler (the official Babel plugin) memoizes components and hooks at build time.
    babel({ presets: [reactCompilerPreset()] }),
  ],
})
