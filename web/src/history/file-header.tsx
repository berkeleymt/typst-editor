import { useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { Button, Heading } from 'react-aria-components'

import type { ChangedFile } from '@/lib/api'
import { contentQuery, type LogEntry } from '@/lib/history'
import { Button as PushButton, IconButton } from '@/ui/button'
import { ChevronRight, History, MoreHorizontal, Undo as UndoIcon } from '@/ui/icons'
import { Menu } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, motion, text } from '@/ui/tokens.stylex'
import { LineCounts } from '@/workspace/line-counts'
import type { Target, Undo } from './restore'

const styles = stylex.create({
  root: { display: 'flex', alignItems: 'center', gap: 4, flexGrow: 1, minWidth: 0, height: '100%', marginInlineStart: -12, marginInlineEnd: -8 },
  heading: { flexGrow: 1, minWidth: 0, height: '100%' },
  toggle: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', height: '100%', paddingInlineStart: 12, textAlign: 'left', fontWeight: 500 },
  chevron: { color: color.ink3, transitionProperty: 'rotate', transitionDuration: motion.quick },
  open: { rotate: '90deg' },
  kind: { fontSize: text.small, fontWeight: 400, color: color.ink3, flexShrink: 0 },
  added: { color: color.ok },
  deleted: { color: color.bad },
})

const kinds = { added: 'Added', modified: 'Changed', deleted: 'Deleted' }

type Props = {
  slug: string
  entry: LogEntry
  file: ChangedFile
  isOpen: boolean
  onToggle: () => void
  onShowFile: (path: string) => void
  /** Missing for people who can only view. */
  onRestore?: (target: Target) => void
  onUndo?: (what: Undo) => void
  isRestoring: boolean
}

/** What an entry did to one file, above its lines. */
export function FileHeader({ slug, entry, file, isOpen, onToggle, onShowFile, onRestore, onUndo, isRestoring }: Props) {
  const isSettled = entry.kind === 'commit' && !!entry.resolved?.paths.includes(file.path)
  // Git doesn't say so when settling a conflict kept the file deleted.
  const result = useQuery({ ...contentQuery(slug, entry.id, file.path), enabled: isSettled })
  const isThere = isSettled ? result.data?.kind === 'text' || result.data?.kind === 'binary' : file.kind !== 'deleted'
  const lines = entry.kind === 'commit' ? entry.lines[file.path] : undefined
  const isPlain = entry.kind === 'saved' || (file.kind === 'modified' && !!lines)
  const kind = isSettled ? 'Resolved a conflict' : file.kind === 'renamed' ? `Renamed from ${file.from}` : isPlain ? '' : kinds[file.kind]
  const isOnlyMoved = file.kind === 'renamed' && lines?.added === 0 && lines.removed === 0
  const undo = onUndo && entry.kind === 'commit' && !isSettled && !isOnlyMoved ? () => onUndo({ path: file.path, commit: entry.id, wasAdded: file.kind === 'added' }) : undefined
  const undoLabel = file.kind === 'deleted' ? 'Restore file' : 'Undo change'
  const restore = onRestore && isThere ? () => onRestore({ path: file.path, commit: entry.id }) : undefined
  return (
    <div {...stylex.props(styles.root)}>
      <Heading level={3} className={cls(styles.heading)}>
        <Button aria-expanded={isOpen} onPress={onToggle} className={(s) => cls(styles.toggle, s.isFocusVisible && shared.focusInset)}>
          <ChevronRight size={12} {...stylex.props(styles.chevron, isOpen && styles.open)} />
          <span {...stylex.props(shared.truncate)}>{file.path}</span>
          {kind && <span {...stylex.props(styles.kind, file.kind === 'added' && styles.added, file.kind === 'deleted' && styles.deleted)}>{kind}</span>}
          {lines && <LineCounts {...lines} />}
        </Button>
      </Heading>
      <IconButton label="Show only this file's history" size="sm" side="left" onPress={() => onShowFile(file.path)}>
        <History size={15} />
      </IconButton>
      {undo && (
        <PushButton size="sm" aria-label={`${undoLabel} ${file.path}`} isDisabled={isRestoring} onPress={undo}>
          {undoLabel}
        </PushButton>
      )}
      {restore && !undo && (
        <PushButton size="sm" aria-label={`Restore file ${file.path}`} isDisabled={isRestoring} onPress={restore}>
          Restore file
        </PushButton>
      )}
      {restore && undo && (
        <Menu label={`More actions for ${file.path}`} align="end" entries={[{ label: 'Restore this version…', icon: <UndoIcon size={14} />, disabled: isRestoring, run: restore }]}>
          <IconButton label={`More actions for ${file.path}`} size="sm">
            <MoreHorizontal size={15} />
          </IconButton>
        </Menu>
      )}
    </div>
  )
}
