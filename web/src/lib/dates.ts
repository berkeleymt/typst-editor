const DAY = 86_400_000
const midnight = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()

/** `Today`, `Yesterday`, or the date, with the year once it isn't this one. */
export function dayName(date: Date, now = new Date()): string {
  // Rounded, as a day is an hour shorter or longer when the clocks change.
  const days = Math.round((midnight(now) - midnight(date)) / DAY)
  if (days === 0) return 'Today'
  if (days === 1) return 'Yesterday'
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year })
}

/** As short as still says which day: the weekday within the last week, and the date before that. */
export function shortDayName(date: Date, now = new Date()): string {
  const days = Math.round((midnight(now) - midnight(date)) / DAY)
  if (days === 0 || days === 1) return dayName(date, now)
  if (days > 1 && days < 7) return date.toLocaleDateString(undefined, { weekday: 'long' })
  const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year })
}

export const timeOfDay = (date: Date) => date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
