import * as stylex from '@stylexjs/stylex'
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useMemo, useState } from 'react'

import type { ChangedFile } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import type { FinishedId } from '@/lib/address'
import { aboutFirst, filesOf, type LogEntry } from '@/lib/history'
import type { SavedView } from '@/lib/tabs'
import { Avatar } from '@/ui/avatar'
import { IconButton } from '@/ui/button'
import { DiffBuffer } from '@/ui/diff-buffer'
import { MoreHorizontal, Undo } from '@/ui/icons'
import { ImageDiff } from '@/ui/image-diff'
import { Menu } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, text } from '@/ui/tokens.stylex'
import { FileHeader } from './file-header'
import { personOf } from './person'
import { useRestore } from './restore'
import { SettledConflict } from './settled-conflict'
import { type FinishedFile, sidesOf, useFileAt } from './use-file-at'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  // In a narrow pane the buttons go below the words.
  header: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 8, minHeight: 38, paddingBlock: 4, flexShrink: 0, paddingInlineStart: 12, paddingInlineEnd: 6, borderBottomWidth: 1, borderColor: color.line },
  about: { display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexShrink: 1, flexBasis: 120, minWidth: 0, overflow: 'hidden' },
  buttons: { display: 'flex', alignItems: 'center', gap: 8, marginInlineStart: 'auto' },
  title: { fontWeight: 600 },
  by: { flexShrink: 3, color: color.ink3, fontSize: text.small },
  id: { flexShrink: 0, color: color.ink3, fontSize: text.small },
  files: { flexGrow: 1, minHeight: 0 },
  none: { padding: 16, color: color.ink3 },
})

/** Opening more than this many at once would be slow, and nobody reads them all. */
const OPEN_AT_FIRST = 20

/** The names of a file that the history was filtered to when it opened `commit`. With `isTab`, only the commit's tab was opened after that, which is as it was left. */
export type OpenedFor = { commit: FinishedId; names: string[]; isTab?: boolean }

type Props = {
  slug: string
  entry: LogEntry
  /** Its file comes first, and the others stay closed. */
  openedFor: OpenedFor | null
  savedView: SavedView
  vimKeys: boolean
  relativeNumbers: boolean
  onVimMode: (mode: string) => void
  onShowFile: (path: string) => void
  /** Opens the list of uncommitted changes, with a file behind it if there is one. */
  onOpenChanges: (path?: string) => void
  /** Goes at the end of its header. */
  action?: ReactNode
}

/** What one commit changed, or one saved text, as one text to read. */
export function Entry({ slug, entry, openedFor, savedView, vimKeys, relativeNumbers, onVimMode, onShowFile, onOpenChanges, action }: Props) {
  const { restore: put, undo: takeBack, isRestoring, dialog } = useRestore({ slug, entry: entry.id, onOpenChanges })
  // Other branches are only for looking at.
  const isAside = entry.kind === 'commit' && entry.aside
  const restore = isAside ? undefined : put
  const undo = isAside ? undefined : takeBack
  const at = new Date(entry.time * 1000)

  const isAbout = (file: ChangedFile) => !!openedFor && (openedFor.names.includes(file.path) || (file.kind === 'renamed' && openedFor.names.includes(file.from)))
  const isAsked = !!openedFor && !openedFor.isTab
  const atFirst = () => {
    const files = aboutFirst(filesOf(entry), isAbout)
    const about = files.filter(isAbout)
    return { files, open: new Set((about.length > 0 ? about : files).slice(0, OPEN_AT_FIRST).map(({ path }) => path)), jump: isAsked && about.length > 0 ? { path: about[0].path } : undefined }
  }
  const [{ files, open, jump }, setList] = useState(() => {
    const view = savedView.view()
    const left = view.kind === 'left' && !isAsked ? view.files : undefined
    if (!left) return atFirst()
    const place = new Map(left.map(({ path }, i) => [path, i]))
    const files = [...filesOf(entry)].sort((a, b) => (place.get(a.path) ?? left.length) - (place.get(b.path) ?? left.length))
    return { files, open: new Set(left.filter(({ isClosed }) => !isClosed).map(({ path }) => path)), jump: undefined }
  })
  const [lastOpenedFor, setLastOpenedFor] = useState(openedFor)
  if (openedFor !== lastOpenedFor) {
    setLastOpenedFor(openedFor)
    if (isAsked) setList(atFirst())
  }
  const toggle = (path: string) => setList(({ open, ...list }) => ({ ...list, open: open.has(path) ? new Set([...open].filter((other) => other !== path)) : new Set(open).add(path) }))

  const [loaded, setLoaded] = useState<Loaded>(new Map())
  const shown = useMemo(
    () =>
      files.map((file): FinishedFile => {
        const { path } = file
        const { before, now } = sidesOf(entry, file)
        if (!open.has(path)) return { path, kind: 'closed', id: (now ?? before)! }
        return loaded.get(path) ?? { path, kind: 'note', note: 'Loading…', isLoading: true }
      }),
    [entry, files, open, loaded],
  )
  const conflict = entry.kind === 'commit' ? entry.resolved : null
  return (
    <article aria-label={entry.summary} {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.about)}>
          <Avatar person={personOf(entry.author)} size={16} />
          <h2 title={entry.summary} className={cls(styles.title, shared.truncate)}>
            {entry.summary}
          </h2>
          <span className={cls(styles.by, shared.truncate)}>
            {entry.kind === 'saved' ? `Before ${entry.author.name} replaced it` : entry.author.name}, {dayName(at)} at {timeOfDay(at)}
          </span>
          {entry.kind === 'commit' && <span {...stylex.props(styles.id)}>{entry.id.slice(0, 7)}</span>}
        </div>
        <div {...stylex.props(styles.buttons)}>
          {action}
          {entry.kind === 'commit' && restore && (
            <Menu
              label="More actions"
              align="end"
              entries={[{ label: 'Restore whole workspace…', icon: <Undo size={14} />, disabled: isRestoring, run: () => restore({ commit: entry.id }) }]}
            >
              <IconButton label="More actions" size="sm">
                <MoreHorizontal size={15} />
              </IconButton>
            </Menu>
          )}
        </div>
      </header>
      {files.map((file) => open.has(file.path) && <LoadedFile key={file.path} slug={slug} entry={entry} file={file} onLoaded={setLoaded} />)}
      <div {...stylex.props(styles.files)}>
        {files.length === 0 ? (
          <p {...stylex.props(styles.none)}>This commit changed no files.</p>
        ) : (
          <DiffBuffer
            label={entry.summary}
            files={shown}
            readOnly={entry.kind === 'commit' ? "Commits can't be edited" : 'This is an older version, so it can only be read'}
            jump={jump}
            savedView={savedView}
            vimKeys={vimKeys}
            relativeNumbers={relativeNumbers}
            onVimMode={onVimMode}
            onUndo={undo && !isRestoring ? ({ path, lines }) => undo({ path, commit: entry.id, change: lines }) : undefined}
            header={({ path }) => {
              const file = files.find((f) => f.path === path)!
              return <FileHeader slug={slug} entry={entry} file={file} isOpen={open.has(path)} onToggle={() => toggle(path)} onShowFile={onShowFile} onRestore={restore} onUndo={undo} isRestoring={isRestoring} />
            }}
            below={({ path, images }) => (
              <>
                {conflict?.paths.includes(path) && open.has(path) && <SettledConflict slug={slug} conflict={conflict} path={path} onRestore={restore} isRestoring={isRestoring} />}
                {images && <ImageDiff path={path} {...images} />}
              </>
            )}
          />
        )}
      </div>
      {dialog}
    </article>
  )
}

type Loaded = Map<string, FinishedFile>
type FileProps = { slug: string; entry: LogEntry; file: ChangedFile; onLoaded: Dispatch<SetStateAction<Loaded>> }

/** Reads one file for the text; draws nothing itself. */
function LoadedFile({ slug, entry, file, onLoaded }: FileProps) {
  const content = useFileAt(slug, entry, file)
  useEffect(() => onLoaded((old) => new Map(old).set(file.path, content)), [onLoaded, file, content])
  return null
}
