/** Who to tell when a module's state changes, for `useSyncExternalStore`. */
export function createListeners() {
  const listeners = new Set<() => void>()

  return {
    subscribe(listener: () => void) {
      listeners.add(listener)

      return () => listeners.delete(listener)
    },
    notify() {
      listeners.forEach((l) => l())
    },
  }
}
