type Listener = () => void

/** Something React can follow with `useSyncExternalStore`. */
export class Emitter {
  private listeners = new Set<Listener>()
  subscribe = (listener: Listener) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }
  protected emit() {
    for (const listener of [...this.listeners]) listener()
  }
}
