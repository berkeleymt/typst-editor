import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import type { ChangedFile } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { aboutFirst, filesOf, type LogEntry } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { Button } from '@/ui/button'
import { color, text } from '@/ui/tokens.stylex'
import { FileChange } from './file-change'
import { personOf } from './person'
import { useRestore } from './restore'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  // The heading leaves with the changes, for more room in a short window.
  scrolling: { display: 'block', overflow: 'auto' },
  header: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', columnGap: 8, rowGap: 10, paddingBlock: 12, paddingInline: 16, borderBottomWidth: 1, borderColor: color.line, flexShrink: 0 },
  what: { flexGrow: 1, flexBasis: 220, minWidth: 0 },
  title: { fontSize: text.heading, lineHeight: '22px', fontWeight: 600, letterSpacing: '-0.01em', overflowWrap: 'anywhere' },
  by: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, color: color.ink2 },
  hash: { color: color.ink3 },
  oldFile: { flexGrow: 1, minHeight: 0 },
  hidden: { display: 'none' },
  none: { padding: 16, color: color.ink3 },
})

/** Opening more than this many at once would be slow, and nobody reads them all. */
const OPEN_AT_FIRST = 20

type Props = {
  slug: string
  entry: LogEntry
  /** Whether a file is one the list is filtered to; those come first, and the others stay closed. */
  isAbout?: (file: ChangedFile) => boolean
  /** One of the files as it was then, shown instead of the changes. */
  oldFile?: ReactNode
  onShowFile: (path: string) => void
  onRestored: () => void
  /** Missing while there is nothing to browse. */
  onBrowse?: () => void
  onShowChanges: () => void
  onEdit: (path?: string) => void
}

/** What one commit changed, or one saved text, file by file. */
export function Entry({ slug, entry, isAbout, oldFile, onShowFile, onRestored, onBrowse, onShowChanges, onEdit }: Props) {
  const { restore, isRestoring, dialog } = useRestore({ slug, entry: entry.id, path: filesOf(entry)[0]?.path, onRestored, onEdit })
  const at = new Date(entry.time * 1000)
  const all = filesOf(entry)
  const files = isAbout ? aboutFirst(all, isAbout) : all
  const about = isAbout && files.some(isAbout) ? isAbout : undefined
  return (
    <article aria-label={entry.summary} {...stylex.props(styles.root, !oldFile && styles.scrolling)}>
      <header {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.what)}>
          <h2 {...stylex.props(styles.title)}>{entry.summary}</h2>
          <div {...stylex.props(styles.by)}>
            <Avatar person={personOf(entry.author)} size={16} />
            <span>
              {entry.kind === 'saved' ? `Replaced by ${entry.author.name}` : entry.author.name}, {dayName(at)} at {timeOfDay(at)}
            </span>
            {entry.kind === 'commit' && <span {...stylex.props(styles.hash)}>{entry.id.slice(0, 7)}</span>}
          </div>
        </div>
        {entry.kind === 'commit' &&
          (oldFile ? (
            <Button size="sm" onPress={onShowChanges}>
              Show changes
            </Button>
          ) : (
            <Button size="sm" isDisabled={!onBrowse} onPress={onBrowse}>
              Browse this version
            </Button>
          ))}
        {restore && entry.kind === 'commit' && (
          <Button size="sm" isDisabled={isRestoring} onPress={() => restore({ commit: entry.id })}>
            Restore whole workspace
          </Button>
        )}
      </header>
      {oldFile && <div {...stylex.props(styles.oldFile)}>{oldFile}</div>}
      <div {...stylex.props(!!oldFile && styles.hidden)}>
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
            isRestoring={isRestoring}
          />
        ))}
      </div>
      {dialog}
    </article>
  )
}
