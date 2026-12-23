import * as stylex from '@stylexjs/stylex'

import type { ChangedFile } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { aboutFirst, filesOf, type LogEntry } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { IconButton } from '@/ui/button'
import { FolderOpen, MoreHorizontal, Undo } from '@/ui/icons'
import { Menu } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, text } from '@/ui/tokens.stylex'
import { FileChange } from './file-change'
import { personOf } from './person'
import { useRestore } from './restore'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  header: { display: 'flex', alignItems: 'center', gap: 8, height: 38, flexShrink: 0, paddingInlineStart: 12, paddingInlineEnd: 6, borderBottomWidth: 1, borderColor: color.line },
  title: { fontWeight: 600 },
  by: { flexShrink: 3, color: color.ink3, fontSize: text.small },
  id: { flexShrink: 0, color: color.ink3, fontSize: text.small },
  space: { flexGrow: 1 },
  files: { flexGrow: 1, minHeight: 0, overflow: 'auto' },
  none: { padding: 16, color: color.ink3 },
})

/** Opening more than this many at once would be slow, and nobody reads them all. */
const OPEN_AT_FIRST = 20

type Props = {
  slug: string
  entry: LogEntry
  /** Whether a file is one the list is filtered to; those come first, and the others stay closed. */
  isAbout?: (file: ChangedFile) => boolean
  onShowFile: (path: string) => void
  /** Opens the list of uncommitted changes, with a file behind it if there is one. */
  onOpenChanges: (path?: string) => void
  onBrowse: (commit: string) => void
  hrefOfBrowsing: (commit: string) => string
}

/** What one commit changed, or one saved text, file by file. */
export function Entry({ slug, entry, isAbout, onShowFile, onOpenChanges, onBrowse, hrefOfBrowsing }: Props) {
  const { restore: put, undo, isRestoring, dialog } = useRestore({ slug, entry: entry.id, path: filesOf(entry)[0]?.path, onOpenChanges })
  // Other branches are only for looking at.
  const isAside = entry.kind === 'commit' && entry.aside
  const restore = isAside ? undefined : put
  const at = new Date(entry.time * 1000)
  const all = filesOf(entry)
  const files = isAbout ? aboutFirst(all, isAbout) : all
  const about = isAbout && files.some(isAbout) ? isAbout : undefined
  return (
    <article aria-label={entry.summary} {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header)}>
        <Avatar person={personOf(entry.author)} size={16} />
        <h2 title={entry.summary} className={cls(styles.title, shared.truncate)}>
          {entry.summary}
        </h2>
        <span className={cls(styles.by, shared.truncate)}>
          {entry.kind === 'saved' ? `Before ${entry.author.name} replaced it` : entry.author.name}, {dayName(at)} at {timeOfDay(at)}
        </span>
        {entry.kind === 'commit' && <span {...stylex.props(styles.id)}>{entry.id.slice(0, 7)}</span>}
        <span {...stylex.props(styles.space)} />
        {entry.kind === 'commit' && (
          <Menu
            label="More actions"
            align="end"
            entries={[
              { label: 'Browse at this commit', icon: <FolderOpen size={14} />, href: hrefOfBrowsing(entry.id), run: () => onBrowse(entry.id) },
              ...(restore ? [{ label: 'Restore whole workspace…', icon: <Undo size={14} />, disabled: isRestoring, run: () => restore({ commit: entry.id }) }] : []),
            ]}
          >
            <IconButton label="More actions" size="sm">
              <MoreHorizontal size={15} />
            </IconButton>
          </Menu>
        )}
      </header>
      <div {...stylex.props(styles.files)}>
        {files.length === 0 && <p {...stylex.props(styles.none)}>This commit changed no files.</p>}
        {files.map((file, i) => (
          <FileChange
            key={file.path}
            slug={slug}
            entry={entry}
            file={file}
            startsOpen={i < OPEN_AT_FIRST && (!about || about(file))}
            onShowFile={onShowFile}
            onRestore={restore}
            onUndo={isAside ? undefined : undo}
            isRestoring={isRestoring}
          />
        ))}
      </div>
      {dialog}
    </article>
  )
}
