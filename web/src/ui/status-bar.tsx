import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, Dialog, DialogTrigger } from 'react-aria-components'

import { Check, CircleAlert, CloudOff, TriangleAlert } from './icons'
import { Spinner } from './feedback'
import { Floating } from './menu'
import { type ListedProblem, ProblemList } from './problem-list'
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
  dot: { width: 6, height: 6, borderRadius: radius.full, backgroundColor: color.warn },
  space: { flexGrow: 1 },
  bad: { color: color.bad },
  warn: { color: color.warn },
  problems: { width: 420, maxWidth: '90vw', maxHeight: 320, overflow: 'auto', padding: 4, outline: 'none' },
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

export type Sync = 'committed' | 'uncommitted' | 'saving' | 'connecting' | 'offline' | 'signed-out'

const syncText = (branch: string): Record<Sync, string> => ({
  committed: `Everything is on ${branch}`,
  uncommitted: `Saved. Not on ${branch} until you commit.`,
  saving: 'Saving…',
  connecting: 'Connecting…',
  offline: 'Offline. Your edits are kept and sync when you reconnect.',
  'signed-out': 'You were signed out. Your edits are kept and sync when you sign in again.',
})

/** Where what was typed is: on its way, saved for everyone editing, or on the branch. */
export function SyncStatus({ state, branch }: { state: Sync; branch: string }) {
  const isAway = state === 'offline' || state === 'signed-out'
  return (
    <span role="status" {...stylex.props(styles.item, isAway && styles.warn)}>
      {state === 'committed' ? <Check size={13} /> : state === 'uncommitted' ? <span {...stylex.props(styles.dot)} /> : isAway ? <CloudOff size={13} /> : <Spinner size={11} />}
      {syncText(branch)[state]}
    </span>
  )
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** How many errors and warnings there are; opens the list of them. `file` is the open one. */
export function Problems<P extends ListedProblem>({ problems, file, onOpen }: { problems: P[]; file?: string; onOpen: (problem: P) => void }) {
  if (problems.length === 0) return null
  const errors = problems.filter((p) => p.severity === 'error')
  const warnings = problems.filter((p) => p.severity === 'warning')
  return (
    <DialogTrigger>
      <Button className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isFocusVisible && shared.focus)}>
        {errors.length > 0 && (
          <>
            <CircleAlert size={13} {...stylex.props(styles.bad)} />
            <span>{plural(errors.length, 'error')}</span>
          </>
        )}
        {warnings.length > 0 && (
          <>
            <TriangleAlert size={13} {...stylex.props(styles.warn)} />
            <span>{plural(warnings.length, 'warning')}</span>
          </>
        )}
      </Button>
      <Floating placement="top start">
        <Dialog aria-label="Problems" className={cls(styles.problems)}>
          {({ close }) => (
            <ProblemList
              label="Problems"
              problems={[...errors, ...warnings]}
              file={file}
              onOpen={(problem) => {
                close()
                onOpen(problem)
              }}
            />
          )}
        </Dialog>
      </Floating>
    </DialogTrigger>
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
