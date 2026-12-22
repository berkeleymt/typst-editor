import { useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { useEffect, useMemo, useState } from 'react'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'

import { commitUrl, filesAtUrl, jumpToSource, type PagePlace, prepareJumps, type SourcePlace } from '@/lib/api'
import { dayName, timeOfDay } from '@/lib/dates'
import { contentQuery, filesAtQuery, logEntryQuery } from '@/lib/history'
import { foldersKey } from '@/lib/live'
import { Preview } from '@/preview/preview'
import { filesWithErrors, marksIn, type Problem } from '@/preview/problems'
import { Button } from '@/ui/button'
import { CodeEditor, type Mark } from '@/ui/code-editor'
import { EmptyState, Spinner } from '@/ui/feedback'
import { FileTree } from '@/ui/file-tree'
import { Problems, StatusBar } from '@/ui/status-bar'
import { shared } from '@/ui/styles'
import { color } from '@/ui/tokens.stylex'
import { Loading, Note } from './notes'

const styles = stylex.create({
  screen: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, height: '100%', minHeight: 0, backgroundColor: color.panel, color: color.ink },
  bar: { display: 'flex', alignItems: 'center', gap: 12, height: 44, flexShrink: 0, paddingInline: 12, backgroundColor: color.warnSoft, borderBottomWidth: 1, borderColor: color.line },
  when: { color: color.ink2 },
  panes: { display: 'flex', flexGrow: 1, minHeight: 0, overflowX: 'auto', overflowY: 'hidden' },
  files: { width: 240, flexShrink: 0, minHeight: 0, borderRightWidth: 1, borderColor: color.line },
  pane: { flexGrow: 1, flexBasis: 0, minWidth: 280, minHeight: 0 },
  divided: { borderLeftWidth: 1, borderColor: color.line },
  center: { display: 'grid', placeItems: 'center', height: '100%' },
})

type Props = {
  slug: string
  commit: string
  /** The open file; `main.typ`, or else the first one, when not given. */
  file?: string
  onOpen: (path: string) => void
  onClose: () => void
}

/** The whole workspace as it was at a commit: its files, their text and the preview, all read only. */
export function BrowseVersion({ slug, commit, file, onOpen, onClose }: Props) {
  const tree = useQuery(filesAtQuery(slug, commit))
  const { data: entry } = useQuery(logEntryQuery(slug, commit))
  const [goTo, setGoTo] = useState<SourcePlace | null>(null)
  const [problems, setProblems] = useState<Problem[]>([])
  // The file being previewed when a click in the preview led to another one.
  const [cameFrom, setCameFrom] = useState<{ main: string; to: string } | null>(null)

  const paths = useMemo(() => tree.data?.files.map((f) => f.path) ?? [], [tree.data])
  const has = (path: string) => paths.includes(path)
  const open = file ?? (has('main.typ') ? 'main.typ' : paths[0])
  const followed = cameFrom?.to === open ? cameFrom?.main : undefined
  const main = has('main.typ') ? 'main.typ' : followed ?? (open?.endsWith('.typ') && has(open) ? open : null)
  const marks = useMemo(() => marksIn(problems, open), [problems, open])
  const errorFiles = useMemo(() => filesWithErrors(problems), [problems])
  const at = entry && new Date(entry.time * 1000)

  function openAt(place: SourcePlace) {
    setGoTo({ ...place })
    setCameFrom(main ? { main, to: place.path } : null)
    onOpen(place.path)
  }
  const openProblem = ({ place }: Problem) => place && openAt(place)
  async function showSource(place: PagePlace) {
    if (!main) return
    const found = await jumpToSource(commitUrl(slug, commit), main, place)
    if (found) openAt(found)
  }

  return (
    <section aria-label="Old version" {...stylex.props(styles.screen)}>
      <div {...stylex.props(styles.bar)}>
        <div {...stylex.props(shared.grow, shared.truncate)}>
          <strong>{entry?.summary ?? commit.slice(0, 7)}</strong>
          <span {...stylex.props(styles.when)}>
            {entry && at && ` by ${entry.author.name}, ${dayName(at)} at ${timeOfDay(at)}`}. Read only.
          </span>
        </div>
        <Button size="sm" onPress={onClose}>
          Back to history
        </Button>
      </div>
      {tree.isPending ? (
        <div role="status" aria-label="Loading" {...stylex.props(styles.center)}>
          <Spinner />
        </div>
      ) : tree.isError ? (
        <div {...stylex.props(styles.center)}>
          <EmptyState title="Couldn't load this version" action={<Button onPress={() => tree.refetch()}>Try again</Button>}>
            {tree.error.message}
          </EmptyState>
        </div>
      ) : (
        <div {...stylex.props(styles.panes)}>
          <div {...stylex.props(styles.files)}>
            <FileTree
              title="Files"
              files={paths}
              selected={open}
              errors={errorFiles}
              canEdit={false}
              storageKey={foldersKey(slug)}
              onSelect={(path) => {
                setCameFrom(null)
                onOpen(path)
              }}
              onCreate={ignore}
              onRename={ignore}
              onDelete={ignore}
              onUpload={ignore}
            />
          </div>
          <div {...stylex.props(styles.pane)}>
            {open ? <OldFile key={open} slug={slug} commit={commit} path={open} marks={marks} goTo={goTo?.path === open ? goTo : null} /> : <Note>This version has no files.</Note>}
          </div>
          {main && (
            <div {...stylex.props(styles.pane, styles.divided)}>
              <Preview
                filesUrl={filesAtUrl(slug, commit)}
                files={tree.data.files}
                version={commit}
                main={main}
                live={null}
                onClickPage={showSource}
                onEnterPages={() => void prepareJumps(commitUrl(slug, commit), main)}
                onProblems={setProblems}
                open={open}
                onOpenProblem={openProblem}
                canFix={false}
              />
            </div>
          )}
        </div>
      )}
      {problems.length > 0 && (
        <StatusBar>
          <Problems problems={problems} file={open} onOpen={openProblem} />
        </StatusBar>
      )}
    </section>
  )
}

/** The file tree doesn't offer these when it can't edit. */
const ignore = () => {}

function OldFile({ slug, commit, path, ...shown }: { slug: string; commit: string; path: string; marks: Mark[]; goTo: SourcePlace | null }) {
  const { data, error } = useQuery(contentQuery(slug, { commit }, path))
  if (error) return <Note>Couldn't load this file: {error.message}</Note>
  if (!data) return <Loading />
  if (data.kind === 'missing') return <Note>{path} isn't in this version.</Note>
  if (data.kind === 'binary') return <Note>This isn't a text file, so it can't be shown here.</Note>
  return <OldText content={data.text} {...shown} />
}

/** The editor only shows shared texts, so this makes one that nobody shares. */
function OldText({ content, marks, goTo }: { content: string; marks: Mark[]; goTo: SourcePlace | null }) {
  const [shown, setShown] = useState<{ text: Y.Text; awareness: Awareness } | null>(null)
  useEffect(() => {
    const doc = new Y.Doc()
    const text = doc.getText()
    text.insert(0, content)
    const awareness = new Awareness(doc)
    setShown({ text, awareness })
    return () => {
      awareness.destroy()
      doc.destroy()
    }
  }, [content])
  return shown && <CodeEditor text={shown.text} awareness={shown.awareness} readOnly="This is an old version, so it can't be changed" autoFocus={false} marks={marks} goTo={goTo} />
}
