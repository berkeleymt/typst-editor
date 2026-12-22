import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, Dialog, DialogTrigger } from 'react-aria-components'

import { Check, CircleAlert, CloudOff, FileText, TriangleAlert } from './icons'
import { Spinner } from './feedback'
import { Floating } from './menu'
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
  problems: { width: 420, maxWidth: '90vw', maxHeight: 320, overflow: 'auto', padding: 4, outline: 'none' },
  problem: { display: 'flex', gap: 8, width: '100%', paddingBlock: 6, paddingInline: 8, borderRadius: radius.control, textAlign: 'start', color: color.ink },
  problemHovered: { backgroundColor: color.hover },
  problemIcon: { flexShrink: 0, marginTop: 2 },
  words: { display: 'flex', flexDirection: 'column', overflowWrap: 'anywhere' },
  where: { color: color.ink3, fontSize: text.small },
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

type Problem = { severity: 'error' | 'warning'; message: string; where?: string; trace?: string[]; place?: object }

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** How many errors and warnings there are; opens the list of them. Those with a `place` can be chosen. */
export function Problems<P extends Problem>({ problems, onOpen }: { problems: P[]; onOpen: (problem: P) => void }) {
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
            <ul role="list" aria-label="Problems">
              {[...errors, ...warnings].map((problem, i) => {
                const Icon = problem.severity === 'error' ? CircleAlert : TriangleAlert
                return (
                  <li key={i}>
                    <Button
                      isDisabled={!problem.place}
                      onPress={() => {
                        close()
                        onOpen(problem)
                      }}
                      className={(s) => cls(styles.problem, s.isHovered && styles.problemHovered, s.isFocusVisible && shared.focusInset)}
                    >
                      <Icon size={15} {...stylex.props(styles.problemIcon, problem.severity === 'error' ? styles.bad : styles.warn)} />
                      <span {...stylex.props(shared.grow, styles.words)}>
                        <span>{problem.message}</span>
                        {problem.where && <span {...stylex.props(shared.inlineCode, styles.where)}>{problem.where}</span>}
                        {problem.trace?.map((place, j) => (
                          <span key={j} {...stylex.props(styles.where)}>
                            from <span {...stylex.props(shared.inlineCode)}>{place}</span>
                          </span>
                        ))}
                      </span>
                    </Button>
                  </li>
                )
              })}
            </ul>
          )}
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}

/** How many files use the open one; opens the list of them. */
export function UsedBy({ users, onOpen }: { users: { path: string; through?: string }[]; onOpen: (path: string) => void }) {
  if (users.length === 0) return null
  return (
    <DialogTrigger>
      <Button className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isFocusVisible && shared.focus)}>Used by {plural(users.length, 'file')}</Button>
      <Floating placement="top end">
        <Dialog aria-label="Used by" className={cls(styles.problems)}>
          {({ close }) => (
            <ul role="list" aria-label="Used by">
              {users.map(({ path, through }) => (
                <li key={path}>
                  <Button
                    onPress={() => {
                      close()
                      onOpen(path)
                    }}
                    className={(s) => cls(styles.problem, s.isHovered && styles.problemHovered, s.isFocusVisible && shared.focusInset)}
                  >
                    <FileText size={15} {...stylex.props(styles.problemIcon)} />
                    <span {...stylex.props(shared.grow, styles.words)}>
                      <span>{path}</span>
                      {through && <span {...stylex.props(styles.where)}>through {through}</span>}
                    </span>
                  </Button>
                </li>
              ))}
            </ul>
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
