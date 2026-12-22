import * as stylex from '@stylexjs/stylex'

import type { ChangedFile } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { aboutFirst, type LogEntry } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { color, text } from '@/ui/tokens.stylex'
import { FileChange } from './file-change'
import { personOf } from './person'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  header: { paddingBlock: 12, paddingInline: 16, borderBottomWidth: 1, borderColor: color.line, flexShrink: 0 },
  title: { fontSize: text.heading, lineHeight: '22px', fontWeight: 600, letterSpacing: '-0.01em', overflowWrap: 'anywhere' },
  by: { display: 'flex', alignItems: 'center', gap: 6, marginTop: 4, color: color.ink2 },
  hash: { color: color.ink3 },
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
}

/** What one commit changed, or one saved text, file by file. */
export function Entry({ slug, entry, isAbout, onShowFile }: Props) {
  const at = new Date(entry.time * 1000)
  const files = isAbout ? aboutFirst(entry.files, isAbout) : entry.files
  const about = isAbout && files.some(isAbout) ? isAbout : undefined
  return (
    <article aria-label={entry.summary} {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header)}>
        <h2 {...stylex.props(styles.title)}>{entry.summary}</h2>
        <div {...stylex.props(styles.by)}>
          <Avatar person={personOf(entry.author)} size={16} />
          <span>
            {entry.kind === 'saved' ? `Replaced by ${entry.author.name}` : entry.author.name}, {dayName(at)} at {timeOfDay(at)}
          </span>
          {entry.kind === 'commit' && <span {...stylex.props(styles.hash)}>{entry.id.slice(0, 7)}</span>}
        </div>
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
          />
        ))}
      </div>
    </article>
  )
}
