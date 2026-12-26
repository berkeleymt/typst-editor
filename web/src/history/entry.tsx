import * as stylex from '@stylexjs/stylex'
import { type Ref, type Dispatch, type SetStateAction, useEffect, useMemo, useState } from 'react'

import type { Unsettled } from '@/lib/generated/Unsettled'
import type { ChangedFile } from '@/lib/api'
import { dayName, shortDayName, timeOfDay } from '@/lib/dates'
import type { FinishedId } from '@/lib/address'
import { aboutFirst, filesOf, type LogEntry, totalLines } from '@/lib/history'
import type { SavedView } from '@/lib/tabs'
import { Avatar } from '@/ui/avatar'
import { IconButton } from '@/ui/button'
import { DiffBuffer, type DiffBufferHandle } from '@/ui/diff-buffer'
import { MoreHorizontal, Undo } from '@/ui/icons'
import { ImageDiff } from '@/ui/image-diff'
import { Menu } from '@/ui/menu'
import { shared } from '@/ui/styles'
import { color, text } from '@/ui/tokens.stylex'
import { LineCounts } from '@/ui/line-counts'
import { FileActions, statusOf, useIsThere } from './file-actions'
import { personOf } from './person'
import { useRestore } from './restore'
import { SettledConflict } from './settled-conflict'
import { type FinishedFile, useFileAt, useKnown } from './use-file-at'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  header: { display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0, paddingBlock: 8, paddingInlineStart: 12, paddingInlineEnd: 6, borderBottomWidth: 1, borderColor: color.line },
  // In a narrow pane the buttons go below the message.
  top: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', columnGap: 12, rowGap: 4 },
  // It leaves room for the files in a short window.
  message: { flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0, maxHeight: 'min(160px, 20vh)', overflowY: 'auto', paddingBlock: 2, overflowWrap: 'anywhere' },
  title: { fontWeight: 600 },
  body: { marginBlockStart: 4, whiteSpace: 'pre-wrap' },
  actions: { display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, marginInlineStart: 'auto' },
  about: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 12, rowGap: 2, color: color.ink3, fontSize: text.small },
  by: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 },
  files: { flexGrow: 1, minHeight: 0 },
  none: { padding: 16, color: color.ink3 },
})

/** Showing more than this many at once would be slow, and nobody reads them all. */
const OPEN_AT_FIRST = 20

/** The names of a file that the history was filtered to when it opened `commit`. With `isTab`, only the commit's tab was opened after that, which is as it was left. */
export type OpenedFor = { commit: FinishedId; names: string[]; isTab?: boolean }

type Props = {
  slug: string
  entry: LogEntry
  editor: Ref<DiffBufferHandle>
  /** Its file comes first, and the others stay closed. */
  openedFor: OpenedFor | null
  savedView: SavedView
  vimKeys: boolean
  relativeNumbers: boolean
  onVimMode: (mode: string) => void
  onShowFile: (path: string) => void
  /** Opens a file by itself, as it was then. */
  onOpen: (path: string) => void
  hrefOf: (path: string) => string
  /** Opens the list of uncommitted changes, with a file behind it if there is one. */
  onOpenChanges: (path?: string) => void
  onOpenConflict: (conflict: Unsettled) => void
}

/** What one commit changed, or one saved text, as one text to read. */
export function Entry({ slug, entry, editor, openedFor, savedView, vimKeys, relativeNumbers, onVimMode, onShowFile, onOpen, hrefOf, onOpenChanges, onOpenConflict }: Props) {
  const { restore: put, undo: takeBack, isRestoring, dialog } = useRestore({ slug, entry: entry.id, onOpenChanges, onOpenConflict })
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
    const open = new Set((about.length > 0 ? about : files).slice(0, OPEN_AT_FIRST))
    return { files, closed: new Set(files.filter((file) => !open.has(file)).map(({ path }) => path)), jump: isAsked && about.length > 0 ? { path: about[0].path } : undefined }
  }
  const [{ files, closed, jump }, setList] = useState(() => {
    const view = savedView.view()
    const left = view.kind === 'left' && !isAsked ? view.files : undefined
    if (!left) return atFirst()
    const place = new Map(left.map(({ path }, i) => [path, i]))
    const files = [...filesOf(entry)].sort((a, b) => (place.get(a.path) ?? left.length) - (place.get(b.path) ?? left.length))
    return { files, closed: undefined, jump: undefined }
  })
  const [lastOpenedFor, setLastOpenedFor] = useState(openedFor)
  if (openedFor !== lastOpenedFor) {
    setLastOpenedFor(openedFor)
    if (isAsked) setList(atFirst())
  }
  const fileAt = (path: string) => files.find((file) => file.path === path)!
  const isThere = useIsThere(slug, entry, files)

  const known = useKnown(slug, entry, files)
  const uncounted = known?.uncounted
  const [loaded, setLoaded] = useState<Loaded>(new Map())
  const shown = useMemo(
    () =>
      files.map((file): FinishedFile => {
        const { path } = file
        const content = loaded.get(path) ?? { path, kind: 'note', note: 'Loading…', isLoading: true }
        return { ...content, from: file.kind === 'renamed' ? file.from : undefined, status: statusOf(entry, file, content, !!uncounted?.has(path)) }
      }),
    [entry, files, loaded, uncounted],
  )
  const isCounted = !!uncounted && shown.every(({ path, isLoading }) => !isLoading || uncounted.has(path))
  const conflict = entry.kind === 'commit' ? entry.resolved : null
  return (
    <article aria-label={entry.summary} {...stylex.props(styles.root)}>
      <header {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.top)}>
          <div {...stylex.props(styles.message)}>
            <h2 {...stylex.props(styles.title)}>{entry.summary}</h2>
            {entry.kind === 'commit' && entry.body && <p {...stylex.props(styles.body)}>{entry.body}</p>}
          </div>
          <div {...stylex.props(styles.actions)}>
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
        </div>
        <div {...stylex.props(styles.about)}>
          <span title={`${dayName(at)} at ${timeOfDay(at)}`} {...stylex.props(styles.by)}>
            <Avatar person={personOf(entry.author)} size={16} />
            <span {...stylex.props(shared.truncate)}>
              {entry.kind === 'saved' ? `Before ${entry.author.name} replaced it` : entry.author.name}, {shortDayName(at)} at {timeOfDay(at)}
            </span>
          </span>
          {entry.kind === 'commit' && <span>{entry.id.slice(0, 7)}</span>}
          {entry.files.length > 0 && (
            <span>
              {entry.files.length} changed {entry.files.length === 1 ? 'file' : 'files'}
            </span>
          )}
          {isCounted && <LineCounts {...totalLines(shown.flatMap(({ counts }) => counts ?? []))} />}
        </div>
      </header>
      {/* Also the closed ones, for their counts. */}
      {uncounted && files.map((file) => !uncounted.has(file.path) && <LoadedFile key={file.path} slug={slug} entry={entry} file={file} onLoaded={setLoaded} />)}
      <div {...stylex.props(styles.files)}>
        {files.length === 0 ? (
          <p {...stylex.props(styles.none)}>This commit changed no files.</p>
        ) : (
          <DiffBuffer
            handle={editor}
            label={entry.summary}
            files={shown}
            readOnly={entry.kind === 'commit' ? "Commits can't be edited" : 'This is an older version, so it can only be read'}
            jump={jump}
            savedView={savedView}
            vimKeys={vimKeys}
            relativeNumbers={relativeNumbers}
            onVimMode={onVimMode}
            onUndo={undo && !isRestoring ? ({ path, lines }) => undo({ path, commit: entry.id, change: lines }) : undefined}
            closedAtFirst={closed}
            read={(path) => (!uncounted || uncounted.has(path)) && <LoadedFile slug={slug} entry={entry} file={fileAt(path)} onLoaded={setLoaded} />}
            linkTo={({ path }) => (entry.kind === 'saved' || !isThere(fileAt(path)) ? null : { label: 'Open file', href: hrefOf(path), follow: () => onOpen(path) })}
            actions={({ path }) => <FileActions entry={entry} file={fileAt(path)} isOnlyMoved={known ? known.moved.has(path) : fileAt(path).kind === 'renamed'} isThere={isThere(fileAt(path))} onShowFile={onShowFile} onRestore={restore} onUndo={undo} isRestoring={isRestoring} />}
            below={({ path, images }) => (
              <>
                {conflict?.paths.includes(path) && <SettledConflict slug={slug} conflict={conflict} path={path} onRestore={restore} isRestoring={isRestoring} />}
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
