import { useSyncExternalStore } from 'react'

/** `light` or `dark` once picked; `system` (nothing stored) follows the device. */
type Theme = 'light' | 'dark' | 'system'

const device = matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()

function stored(): Theme {
  try {
    const theme = localStorage.getItem('theme')

    return theme === 'light' || theme === 'dark' ? theme : 'system'
  } catch {
    return 'system'
  }
}

/** Puts the theme on <html> (index.html does it before the first paint), without animating every color on the way. */
function apply() {
  const theme = stored()
  const dark = theme === 'dark' || (theme === 'system' && device.matches)
  const pause = document.createElement('style')
  pause.textContent = '*,*::before,*::after{transition:none!important}'
  document.head.appendChild(pause)
  document.documentElement.classList.toggle('dark', dark)
  document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
  // Flush styles while transitions are off, then turn them back on.
  void getComputedStyle(document.body).opacity
  setTimeout(() => pause.remove(), 1)

  for (const listener of listeners) listener()
}

/** Keeps following the device, and a pick made in another tab. Call once at startup. */
export function followTheme() {
  device.addEventListener('change', apply)
  addEventListener('storage', (e) => (e.key === 'theme' || e.key === null) && apply())
}

export function setTheme(theme: Theme) {
  try {
    if (theme === 'system') localStorage.removeItem('theme')
    else localStorage.setItem('theme', theme)
  } catch {}

  apply()
}

export function useTheme() {
  return useSyncExternalStore((listener) => {
    listeners.add(listener)

    return () => listeners.delete(listener)
  }, stored)
}
