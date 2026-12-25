import { useQueries } from '@tanstack/react-query'

import type { ChangedFile } from '@/lib/api'
import type { BufferFile } from '@/lib/diff-buffer'
import { contentQuery, type LogEntry } from '@/lib/history'
import { Button as PushButton, IconButton } from '@/ui/button'
import { History, MoreHorizontal, Undo as UndoIcon } from '@/ui/icons'
import { Menu } from '@/ui/menu'
import type { FinishedFile } from './use-file-at'
import type { Target, Undo } from './restore'

const isSettledIn = (entry: LogEntry, { path }: ChangedFile) => entry.kind === 'commit' && !!entry.resolved?.paths.includes(path)

/** What an entry did to a file, beside changing its text. */
export function statusOf(entry: LogEntry, file: ChangedFile, { counts, isLoading }: FinishedFile, isUncounted: boolean): BufferFile['status'] {
  if (isSettledIn(entry, file)) return 'Resolved a conflict'
  if (entry.kind === 'saved') return undefined
  if (file.kind === 'added') return 'Added'
  if (file.kind === 'deleted') return 'Deleted'
  return file.kind === 'modified' && !counts && (!isLoading || isUncounted) ? 'Changed' : undefined
}

/** Whether a file is there after an entry. Git doesn't say so when settling a conflict kept it deleted. */
export function useIsThere(slug: string, entry: LogEntry, files: ChangedFile[]): (file: ChangedFile) => boolean {
  const settled = files.filter((file) => isSettledIn(entry, file))
  const results = useQueries({ queries: settled.map(({ path }) => contentQuery(slug, entry.id, path)) })
  return (file) => {
    const at = settled.findIndex(({ path }) => path === file.path)
    if (at === -1) return file.kind !== 'deleted'
    const kind = results[at].data?.kind
    return kind === 'text' || kind === 'binary'
  }
}

type Props = {
  entry: LogEntry
  file: ChangedFile
  counts: FinishedFile['counts']
  isThere: boolean
  onShowFile: (path: string) => void
  /** Missing for people who can only view. */
  onRestore?: (target: Target) => void
  onUndo?: (what: Undo) => void
  isRestoring: boolean
}

/** What can be done with a file of an entry. */
export function FileActions({ entry, file, counts, isThere, onShowFile, onRestore, onUndo, isRestoring }: Props) {
  const isSettled = isSettledIn(entry, file)
  const isOnlyMoved = file.kind === 'renamed' && counts?.added === 0 && counts.removed === 0
  const undo = onUndo && entry.kind === 'commit' && !isSettled && !isOnlyMoved ? () => onUndo({ path: file.path, commit: entry.id, wasAdded: file.kind === 'added' }) : undefined
  const revertLabel = file.kind === 'deleted' ? 'Restore file' : 'Revert'
  const restore = onRestore && isThere ? () => onRestore({ path: file.path, commit: entry.id }) : undefined
  return (
    <>
      <IconButton label="Show only this file's history" size="xs" side="left" onPress={() => onShowFile(file.path)}>
        <History size={14} />
      </IconButton>
      {undo && (
        <PushButton size="xs" aria-label={`${revertLabel} ${file.path}`} isDisabled={isRestoring} onPress={undo}>
          {revertLabel}
        </PushButton>
      )}
      {restore && !undo && (
        <PushButton size="xs" aria-label={`Restore file ${file.path}`} isDisabled={isRestoring} onPress={restore}>
          Restore file
        </PushButton>
      )}
      {restore && undo && (
        <Menu label={`More actions for ${file.path}`} align="end" entries={[{ label: 'Restore this version…', icon: <UndoIcon size={14} />, disabled: isRestoring, run: restore }]}>
          <IconButton label={`More actions for ${file.path}`} size="xs">
            <MoreHorizontal size={14} />
          </IconButton>
        </Menu>
      )}
    </>
  )
}
