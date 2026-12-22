import { useState } from 'react'

/** A setting that this browser remembers. */
export function useStoredSwitch(key: string): [boolean, (isOn: boolean) => void] {
  const [isOn, setIsOn] = useState(() => localStorage.getItem(key) === 'on')
  return [
    isOn,
    (next) => {
      localStorage.setItem(key, next ? 'on' : 'off')
      setIsOn(next)
    },
  ]
}
