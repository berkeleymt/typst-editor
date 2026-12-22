import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button } from 'react-aria-components'

import { Check, CircleAlert, CloudOff } from './icons'
import { Spinner } from './feedback'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  bar: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    height: 28,
    flexShrink: 0,
    paddingInline: 6,
    fontSize: text.small,
    color: color.ink3,
    fontVariantNumeric: 'tabular-nums',
  },
  flush: { height: 32, gap: 10, paddingInline: 8, borderTopWidth: 1, borderColor: color.line },
  bare: { borderTopWidth: 0 },
  item: { display: 'inline-flex', alignItems: 'center', gap: 5, height: 22, paddingInline: 6, borderRadius: radius.inner, whiteSpace: 'nowrap' },
  hovered: { backgroundColor: color.hover, color: color.ink },
  space: { flexGrow: 1 },
  bad: { color: color.bad },
  warn: { color: color.warn },
  mode: { fontSize: text.micro, fontWeight: 600, letterSpacing: '0.03em', backgroundColor: color.pressed, color: color.ink2 },
  insert: { backgroundColor: color.okSoft, color: color.ok },
  visual: { backgroundColor: color.accentSoft, color: color.accentText },
})

export const StatusBar = ({ flush, bare, children }: { flush?: boolean; bare?: boolean; children: ReactNode }) => <footer {...stylex.props(styles.bar, flush && styles.flush, bare && styles.bare)}>{children}</footer>
export const StatusSpace = () => <span {...stylex.props(styles.space)} />

export function StatusItem({ onPress, children }: { onPress?: () => void; children: ReactNode }) {
  if (!onPress) return <span {...stylex.props(styles.item)}>{children}</span>
  return (
    <Button onPress={onPress} className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isFocusVisible && shared.focus)}>
      {children}
    </Button>
  )
}

export type Sync = 'saved' | 'saving' | 'connecting' | 'offline' | 'signed-out'

const syncText: Record<Sync, string> = {
  saved: 'Saved',
  saving: 'Saving…',
  connecting: 'Connecting…',
  offline: 'Offline. Your edits are kept and sync when you reconnect.',
  'signed-out': 'You were signed out. Your edits are kept and sync when you sign in again.',
}

export function SyncStatus({ state }: { state: Sync }) {
  const isAway = state === 'offline' || state === 'signed-out'
  return (
    <span role="status" {...stylex.props(styles.item, isAway && styles.warn)}>
      {state === 'saved' ? <Check size={13} /> : isAway ? <CloudOff size={13} /> : <Spinner size={11} />}
      {syncText[state]}
    </span>
  )
}

export function Problems({ count, onPress }: { count: number; onPress: () => void }) {
  if (count === 0) return null
  return (
    <StatusItem onPress={onPress}>
      <CircleAlert size={13} {...stylex.props(styles.bad)} />
      {count === 1 ? '1 problem' : `${count} problems`}
    </StatusItem>
  )
}

/** Vim's mode, as `CodeEditor` reports it. */
export function VimMode({ mode }: { mode: string }) {
  return (
    <span {...stylex.props(styles.item, styles.mode, mode === 'insert' && styles.insert, mode.startsWith('visual') && styles.visual)}>
      {mode.toUpperCase()}
    </span>
  )
}
