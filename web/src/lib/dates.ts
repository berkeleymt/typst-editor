const DAY = 86_400_000
const RECENT = ['Today', 'Yesterday']
const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
// Rounded, as a day is an hour shorter or longer when the clocks change.
const daysAgo = (date: Date, now: Date) => Math.round((midnight(now) - midnight(date)) / DAY)
const yearOf = (date: Date, now: Date) => (date.getFullYear() === now.getFullYear() ? undefined : 'numeric')

/** `Today`, `Yesterday`, or the date, with the year once it isn't this one. */
export function dayName(date: Date, now = new Date()): string {
  return RECENT[daysAgo(date, now)] ?? date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: yearOf(date, now) })
}

/** As short as still says which day: the weekday within the last week, and the date before that. */
export function shortDayName(date: Date, now = new Date()): string {
  const days = daysAgo(date, now)
  if (RECENT[days]) return RECENT[days]
  if (days > 1 && days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' })
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: yearOf(date, now) })
}

export const timeOfDay = (date: Date) => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
