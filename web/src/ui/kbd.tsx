import * as stylex from '@stylexjs/stylex'

import { color, text } from './tokens.stylex'

const isMac = navigator.platform.startsWith('Mac')
const names: Record<string, string> = isMac
  ? { mod: '⌘', shift: '⇧', alt: '⌥', enter: '↵', escape: 'esc' }
  : { mod: 'Ctrl', shift: 'Shift', alt: 'Alt', enter: 'Enter', escape: 'Esc' }

const styles = stylex.create({
  kbd: { fontFamily: 'inherit', fontSize: text.micro, color: color.ink3, whiteSpace: 'nowrap', flexShrink: 0 },
})

/** A shortcut as the app's commands write it, like `mod+shift+p`. */
export function Kbd({ keys }: { keys: string }) {
  const parts = keys.split('+').map((key) => names[key] ?? (key.length === 1 ? key.toUpperCase() : key))
  return <kbd {...stylex.props(styles.kbd)}>{parts.join(isMac ? '' : '+')}</kbd>
}
