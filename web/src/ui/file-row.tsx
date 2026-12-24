import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import type { BufferFile } from '@/lib/diff-buffer'
import { LinkButton } from './button'
import { ChevronRight } from './icons'
import { LineCounts } from './line-counts'
import { cls, shared } from './styles'
import { color, font, text } from './tokens.stylex'

const styles = stylex.create({
  // As a line of the editor, with the arrow among the line numbers.
  row: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    paddingInlineStart: 'calc(var(--numbers) + 4px)',
    paddingInlineEnd: 6,
    backgroundColor: color.panel,
    fontFamily: font.code,
    fontSize: text.code,
    fontVariantLigatures: 'none',
    lineHeight: 'round(1.65em, 2px)',
    cursor: 'pointer',
  },
  name: { minWidth: 0, fontWeight: 600 },
  arrow: { position: 'absolute', display: 'grid', placeItems: 'center', top: 0, left: 'calc(var(--numbers) - 24px)', zIndex: 2, width: 18, height: '1lh', color: color.ink3 },
  arrowInLine: { left: -24 },
  open: { rotate: '90deg' },
  // Small enough not to make the line of a closed file taller.
  details: { verticalAlign: 'middle', lineHeight: 1, display: 'inline-flex', alignItems: 'center', gap: 8, flexShrink: 0, marginInlineStart: 12, fontFamily: font.ui, fontSize: text.small, fontWeight: 400, color: color.ink3 },
  Added: { color: color.ok },
  Changed: { color: color.ink3 },
  Deleted: { color: color.bad },
  'Resolved a conflict': { color: color.ink3 },
  actions: { position: 'absolute', display: 'flex', alignItems: 'center', gap: 4, top: 0, right: 6, height: '1lh', fontFamily: font.ui, fontWeight: 400, cursor: 'default' },
})

/** Opens a file by itself. */
export type FileLink = { label: string; href: string; follow: () => void }

type Props = {
  file: BufferFile
  isOpen: boolean
  onToggle: () => void
  link: FileLink | null
  actions?: ReactNode
}

/** What is known of a file, after its path. `cm-diff-actions` shows them on the row someone is on. */
function Details({ file: { path, from, status, counts }, link, actions, onPress }: Omit<Props, 'isOpen' | 'onToggle'> & { onPress?: () => void }) {
  return (
    <>
      <span onClick={onPress} {...stylex.props(styles.details)}>
        {from && <span>Renamed from {from}</span>}
        {status && <span {...stylex.props(styles[status])}>{status}</span>}
        {counts && <LineCounts {...counts} />}
      </span>
      <span className={`cm-diff-actions ${cls(styles.actions)}`} onClick={(event) => event.stopPropagation()}>
        {link && (
          <LinkButton size="xs" variant="ghost" aria-label={`${link.label} ${path}`} href={link.href} onFollow={link.follow}>
            {link.label}
          </LinkButton>
        )}
        {actions}
      </span>
    </>
  )
}

function Arrow({ file, isOpen, isInLine, onToggle }: Pick<Props, 'file' | 'isOpen' | 'onToggle'> & { isInLine?: boolean }) {
  return (
    <button
      type="button"
      // A closed file opens with Enter on its line.
      tabIndex={isInLine ? -1 : 0}
      aria-label={file.path}
      aria-expanded={isOpen}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
      {...stylex.props(styles.arrow, isInLine && styles.arrowInLine)}
    >
      <ChevronRight size={12} {...stylex.props(isOpen && styles.open)} />
    </button>
  )
}

/** Above the text of an open file. */
export function OpenFileRow(props: Omit<Props, 'isOpen'>) {
  const { file, onToggle } = props
  return (
    <div className={`cm-diff-row ${cls(styles.row)}`} onClick={onToggle}>
      <Arrow file={file} isOpen onToggle={onToggle} />
      <span title={file.path} className={cls(styles.name, shared.truncate)}>
        {file.path}
      </span>
      <Details file={file} link={props.link} actions={props.actions} />
    </div>
  )
}

/** Beside the path of a closed file, which is a line of the text. */
export function ClosedFileDetails(props: Omit<Props, 'isOpen'>) {
  return (
    <>
      <Arrow file={props.file} isOpen={false} isInLine onToggle={props.onToggle} />
      <Details {...props} onPress={props.onToggle} />
    </>
  )
}
