import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, Dialog, DialogTrigger, Link } from 'react-aria-components'

import { CircleAlert, CloudOff, FileText, TriangleAlert } from './icons'
import { follow } from './link'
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
  // The room below matches what the eye sees between the text and the panels above.
  roomy: { height: 36, gap: 10, paddingInline: 8, paddingBottom: 4 },
  item: { display: 'inline-flex', alignItems: 'center', gap: 5, height: 22, paddingInline: 6, borderRadius: radius.inner, whiteSpace: 'nowrap', cursor: 'default' },
  hovered: { backgroundColor: color.hover, color: color.ink },
  space: { flexGrow: 1 },
  bad: { color: color.bad },
  warn: { color: color.warn },
  problems: { width: 420, maxWidth: '90vw', maxHeight: 320, overflow: 'auto', padding: 4, outline: 'none' },
  user: { display: 'flex', gap: 8, width: '100%', paddingBlock: 6, paddingInline: 8, borderRadius: radius.control, textAlign: 'start', color: color.ink, cursor: 'default' },
  userHovered: { backgroundColor: color.hover },
  words: { display: 'flex', flexDirection: 'column', overflowWrap: 'anywhere' },
  where: { color: color.ink3, fontSize: text.small },
})

/** `roomy` for the one along the bottom of the window. */
export const StatusBar = ({ roomy, children }: { roomy?: boolean; children: ReactNode }) => <footer {...stylex.props(styles.bar, roomy && styles.roomy)}>{children}</footer>
export const StatusSpace = () => <span {...stylex.props(styles.space)} />

export function StatusItem({ href, isNewWindow, children }: { href?: string; isNewWindow?: boolean; children: ReactNode }) {
  if (!href) return <span {...stylex.props(styles.item)}>{children}</span>
  return (
    <Link href={href} target={isNewWindow ? '_blank' : undefined} className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isFocusVisible && shared.focus)}>
      {children}
    </Link>
  )
}

const problemText = {
  offline: 'Disconnected. Keep this tab open to send your edits.',
  'signed-out': 'You were signed out. Keep this tab open and sign in again to send your edits.',
}

/** Why edits aren't being saved. */
export const SyncProblem = ({ state }: { state: keyof typeof problemText }) => (
  <span role="status" {...stylex.props(styles.item, styles.warn)}>
    <CloudOff size={13} />
    {problemText[state]}
  </span>
)

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** How many errors and warnings there are; opens the list of them. `file` is the open one. */
export function Problems<P extends ListedProblem>({ problems, file, onOpen, hrefOf }: { problems: P[]; file?: string; onOpen: (problem: P) => void; hrefOf?: (problem: P) => string | undefined }) {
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
              hrefOf={hrefOf}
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

/** How many files use the open one; opens the list of them. */
export function UsedBy({ users, onOpen, hrefOf }: { users: { path: string; through?: string }[]; onOpen: (path: string) => void; hrefOf: (path: string) => string }) {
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
                  <Link
                    href={hrefOf(path)}
                    onClickCapture={follow(() => {
                      close()
                      onOpen(path)
                    })}
                    className={(s) => cls(styles.user, s.isHovered && styles.userHovered, s.isFocusVisible && shared.focusInset)}
                  >
                    <span {...stylex.props(shared.firstLine)}>
                      <FileText size={15} />
                    </span>
                    <span {...stylex.props(shared.grow, styles.words)}>
                      <span>{path}</span>
                      {through && <span {...stylex.props(styles.where)}>through {through}</span>}
                    </span>
                  </Link>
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
export const VimMode = ({ mode }: { mode: string }) => <StatusItem>{mode.toUpperCase()}</StatusItem>
