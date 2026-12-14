// Formatting is Intl's: it follows the user's locale and costs no bytes.
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const longWeekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' })

export const formatTime = (ts: number) => time.format(ts)

/**
 * The local calendar day as a whole number, so two days subtract to the days between them. Built from the local date
 * through UTC, so a day that DST makes 23 or 25 hours long still counts as one.
 */
export const day = (ts: number) => {
  const d = new Date(ts)

  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86_400_000
}

/** Inbox timestamps: 9:41 today, Tue this week, Oct 3 before that. */
export function formatShort(ts: number) {
  const days = day(Date.now()) - day(ts)

  if (days < 1) return time.format(ts)

  if (days < 7) return weekday.format(ts)

  return date.format(ts)
}

/** Time separators in a chat: Today, Yesterday, Tuesday this week, Oct 3 before that. */
export function formatDay(ts: number) {
  const days = day(Date.now()) - day(ts)

  if (days === 0) return 'Today'

  if (days === 1) return 'Yesterday'

  return days < 7 ? longWeekday.format(ts) : date.format(ts)
}

const ago = new Intl.RelativeTimeFormat(undefined, { style: 'narrow' })

/** Last seen: just now, 5m ago, 3h ago, 2d ago. */
export function formatAgo(ts: number, now: number) {
  const minutes = Math.floor((now - ts) / 60_000)

  if (minutes < 1) return 'just now'

  if (minutes < 60) return ago.format(-minutes, 'minute')

  if (minutes < 24 * 60) return ago.format(-Math.floor(minutes / 60), 'hour')

  return ago.format(-Math.floor(minutes / (24 * 60)), 'day')
}
