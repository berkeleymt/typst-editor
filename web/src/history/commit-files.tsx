import * as stylex from '@stylexjs/stylex'

import { dayName, timeOfDay } from '@/lib/dates'
import { filesOf, type LogEntry } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { LinkButton } from '@/ui/button'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { color, text } from '@/ui/tokens.stylex'
import { LineCounts } from '@/ui/line-counts'
import { personOf } from './person'

const styles = stylex.create({
  top: { display: 'flex', flexDirection: 'column', gap: 6, flexShrink: 0, padding: 12, borderBottomWidth: 1, borderColor: color.line },
  title: { fontWeight: 600, overflowWrap: 'anywhere' },
  by: { display: 'flex', alignItems: 'center', gap: 6, color: color.ink3, fontSize: text.small },
  files: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 96 },
  foot: { display: 'flex', flexDirection: 'column', flexShrink: 0, padding: 12, borderTopWidth: 1, borderColor: color.line },
})

type Props = {
  entry: LogEntry
  /** The address of its changes, with the file to show first. */
  hrefOf: (path?: string) => string
  onOpen: (path?: string) => void
}

/** What a commit changed, beside the list of commits. */
export function CommitFiles({ entry, hrefOf, onOpen }: Props) {
  const at = new Date(entry.time * 1000)
  const files = filesOf(entry)
  const lines = entry.kind === 'commit' ? entry.lines : {}
  return (
    <>
      <div {...stylex.props(styles.top)}>
        <h2 {...stylex.props(styles.title)}>{entry.summary}</h2>
        <span {...stylex.props(styles.by)}>
          <Avatar person={personOf(entry.author)} size={16} />
          {entry.author.name}, {dayName(at)} at {timeOfDay(at)} · {entry.id.slice(0, 7)}
        </span>
      </div>
      <div {...stylex.props(styles.files)}>
        <FileTree
          title="Files in this commit"
          startOpen
          heading={`${files.length} changed ${files.length === 1 ? 'file' : 'files'}`}
          flush
          bare
          files={files.map((file) => file.path)}
          changes={new Map<string, ChangeKind>(files.map((file) => [file.path, file.kind]))}
          renames={new Map(files.flatMap((file) => (file.kind === 'renamed' ? [[file.path, file.from] as const] : [])))}
          details={(path, letter) => (
            <>
              {lines[path] && <LineCounts {...lines[path]} />}
              {!(lines[path] && files.find((file) => file.path === path)?.kind === 'modified') && letter}
            </>
          )}
          onSelect={onOpen}
          hrefOf={hrefOf}
        />
      </div>
      <div {...stylex.props(styles.foot)}>
        <LinkButton href={hrefOf()} onFollow={() => onOpen()}>
          Open changes
        </LinkButton>
      </div>
    </>
  )
}
