import { useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { useMemo, useState } from 'react'
import { Button, Disclosure, DisclosurePanel, Heading } from 'react-aria-components'

import type { ChangedFile } from '@/lib/api'
import { contentQuery, type LogEntry, type Source } from '@/lib/history'
import { imageOf, isSame } from '@/lib/images'
import { Button as PushButton, IconButton } from '@/ui/button'
import { Diff, PlainText } from '@/ui/diff'
import type { ChangedLines } from '@/lib/diff-rows'
import { ChevronRight, History, MoreHorizontal, Undo as UndoIcon } from '@/ui/icons'
import { ImageDiff } from '@/ui/image-diff'
import { Menu } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, motion, text } from '@/ui/tokens.stylex'
import { LineCounts } from '@/workspace/line-counts'
import { Loading, Note } from './notes'
import type { Target, Undo } from './restore'
import { SettledConflict } from './settled-conflict'

const styles = stylex.create({
  file: { borderBottomWidth: 1, borderColor: color.line },
  header: {
    position: 'sticky',
    top: 0,
    zIndex: 1,
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    height: 34,
    paddingInlineEnd: 8,
    backgroundColor: color.strip,
  },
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
  startsOpen: boolean
  onShowFile: (path: string) => void
  /** Missing for people who can only view. */
  onRestore?: (target: Target) => void
  onUndo?: (what: Undo) => void
  isRestoring: boolean
}

/** Which version of the file this entry offers to put back. */
function versionIn(entry: LogEntry, file: ChangedFile): Source | null {
  if (entry.kind === 'saved') return { saved: entry.id }
  return file.kind === 'deleted' ? null : { commit: entry.id }
}

/** One file of an entry; its content is only read once it is open. */
export function FileChange({ slug, entry, file, startsOpen, onShowFile, onRestore, onUndo, isRestoring }: Props) {
  const [open, setOpen] = useState(startsOpen)
  const settled = entry.kind === 'commit' && entry.resolved?.paths.includes(file.path) ? entry.resolved : null
  // Git doesn't say so when settling a conflict kept the file deleted.
  const result = useQuery({ ...contentQuery(slug, { commit: entry.id }, file.path), enabled: !!settled })
  const version = settled && result.data?.kind !== 'text' && result.data?.kind !== 'binary' ? null : versionIn(entry, file)
  const lines = entry.kind === 'commit' ? entry.lines[file.path] : undefined
  const isPlain = entry.kind === 'saved' || (file.kind === 'modified' && !!lines)
  const kind = settled ? 'Resolved a conflict' : file.kind === 'renamed' ? `Renamed from ${file.from}` : isPlain ? '' : kinds[file.kind]
  const isOnlyMoved = file.kind === 'renamed' && lines?.added === 0 && lines.removed === 0
  const undo = onUndo && entry.kind === 'commit' && !settled && !isOnlyMoved ? (change?: ChangedLines) => onUndo({ path: file.path, commit: entry.id, change, wasAdded: file.kind === 'added' }) : undefined
  const undoLabel = file.kind === 'deleted' ? 'Restore file' : 'Undo change'
  const restore = onRestore && version ? () => onRestore({ path: file.path, source: version }) : undefined
  return (
    <Disclosure isExpanded={open} onExpandedChange={setOpen} className={cls(styles.file)}>
      <div {...stylex.props(styles.header)}>
        <Heading level={3} className={cls(styles.heading)}>
          <Button slot="trigger" className={(s) => cls(styles.toggle, s.isFocusVisible && shared.focusInset)}>
            <ChevronRight size={12} {...stylex.props(styles.chevron, open && styles.open)} />
            <span {...stylex.props(shared.truncate)}>{file.path}</span>
            {kind && <span {...stylex.props(styles.kind, file.kind === 'added' && styles.added, file.kind === 'deleted' && styles.deleted)}>{kind}</span>}
            {lines && <LineCounts {...lines} />}
          </Button>
        </Heading>
        <IconButton label="Show only this file's history" size="sm" side="left" onPress={() => onShowFile(file.path)}>
          <History size={15} />
        </IconButton>
        {undo && (
          <PushButton size="sm" aria-label={`${undoLabel} ${file.path}`} isDisabled={isRestoring} onPress={() => undo()}>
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
      <DisclosurePanel>
        {!open ? null : entry.kind === 'saved' ? (
          <Saved slug={slug} id={entry.id} path={file.path} />
        ) : settled ? (
          <SettledConflict slug={slug} commit={entry.id} conflict={settled} path={file.path} onRestore={onRestore} isRestoring={isRestoring} />
        ) : (
          <Change slug={slug} commit={entry.id} parent={entry.parent} file={file} onUndo={isRestoring ? undefined : undo} />
        )}
      </DisclosurePanel>
    </Disclosure>
  )
}

function Saved({ slug, id, path }: { slug: string; id: string; path: string }) {
  const { data, error } = useQuery(contentQuery(slug, { saved: id }, path))
  const image = useMemo(() => imageOf(data, path), [data, path])
  if (error) return <Note>Couldn't load this text: {error.message}</Note>
  if (!data) return <Loading />
  if (image) return <ImageDiff path={path} before={null} after={image} />
  return data.kind === 'text' ? <PlainText text={data.text} /> : <Note>This isn't a text file, so it can't be shown here.</Note>
}

function Change({ slug, commit, parent, file, onUndo }: { slug: string; commit: string; parent: string | null; file: ChangedFile; onUndo?: (change: ChangedLines) => void }) {
  const hasBefore = file.kind !== 'added' && parent !== null
  const hasAfter = file.kind !== 'deleted'
  const oldPath = file.kind === 'renamed' ? file.from : file.path
  const before = useQuery({ ...contentQuery(slug, { commit: parent ?? '' }, oldPath), enabled: hasBefore })
  const after = useQuery({ ...contentQuery(slug, { commit }, file.path), enabled: hasAfter })
  const oldImage = useMemo(() => imageOf(before.data, oldPath), [before.data, oldPath])
  const newImage = useMemo(() => imageOf(after.data, file.path), [after.data, file.path])
  const error = before.error ?? after.error
  if (error) return <Note>Couldn't load this file: {error.message}</Note>
  if ((hasBefore && !before.data) || (hasAfter && !after.data)) return <Loading />

  if (file.kind === 'renamed' && isSame(before.data, after.data)) return <Note>Moved without other changes.</Note>
  if ((oldImage || !hasBefore) && (newImage || !hasAfter)) return <ImageDiff path={file.path} before={oldImage} after={newImage} />
  if (before.data?.kind === 'binary' || after.data?.kind === 'binary') return <Note>This isn't a text file, so its changes can't be shown here.</Note>
  const old = before.data?.kind === 'text' ? before.data.text : ''
  const now = after.data?.kind === 'text' ? after.data.text : ''
  if (old === now) return <Note>This file is empty.</Note>
  return <Diff before={old} after={now} onUndo={hasBefore && hasAfter ? onUndo : undefined} />
}
