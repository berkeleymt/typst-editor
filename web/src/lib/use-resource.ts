import { type DependencyList, useEffect, useState } from 'react'

/**
 * Something that must be created after mount and disposed of on unmount or
 * when `deps` change (a socket, a subscription). Null until it exists.
 */
export function useResource<T>(create: () => T, dispose: (resource: T) => void, deps: DependencyList): T | null {
  const [resource, setResource] = useState<T | null>(null)
  // oxlint-disable-next-line react-hooks/exhaustive-deps -- the caller lists what the resource depends on
  useEffect(() => {
    const created = create()
    // oxlint-disable-next-line react/set-state-in-effect -- the resource only exists once the effect has run
    setResource(created)
    return () => {
      setResource(null)
      dispose(created)
    }
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  return resource
}
