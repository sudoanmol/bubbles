import { useEffect, useState } from 'react'

/**
 * The time, for anything shown relative to now (edit windows, "active 5m ago"). `every` says how often it updates,
 * given the time it last did, or null to stop the clock while nothing on screen depends on it. Deciding from that
 * time lets the clock stop itself on the tick where the last thing that needed it ran out.
 */
export function useNow(every: (now: number) => number | null) {
  const [now, setNow] = useState(Date.now)
  const ms = every(now)
  useEffect(() => {
    if (ms === null) return
    const timer = setInterval(() => setNow(Date.now()), ms)

    return () => clearInterval(timer)
  }, [ms])

  return now
}
