import type { Place } from '../ui/code-editor'

/** Where the cursor is, kept out of React state so that moving it redraws only what shows it. */
export class Cursor {
  private place: Place = { line: 1, column: 1 }
  private listeners = new Set<() => void>()

  get = () => this.place
  set = (place: Place) => {
    this.place = place
    this.listeners.forEach((listener) => listener())
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}
