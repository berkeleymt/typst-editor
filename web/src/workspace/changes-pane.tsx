import * as stylex from '@stylexjs/stylex'
import { type Dispatch, type SetStateAction, useCallback, useEffect, useMemo, useState } from 'react'

import type { SessionView } from '@/lib/api'
import type { BufferFile } from '@/lib/diff-buffer'
import { inTreeOrder } from '@/lib/tree'
import { LinkButton } from '@/ui/button'
import { DiffBuffer } from '@/ui/diff-buffer'
import { EmptyState } from '@/ui/feedback'
import { ImageDiff } from '@/ui/image-diff'
import { shared } from '@/ui/styles'
import { LineCounts } from './line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  title: { display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, fontWeight: 500 },
})

/** The file to bring into view. A new object brings it back after scrolling away. */
export type Jump = { path: string }

type Props = {
  slug: string
  session: SessionView
  jump: Jump
  vimKeys: boolean
  onEdit: (path: string) => void
  hrefOf: (path: string) => string
}

type Loaded = Map<string, BufferFile>

/** Everything that isn't committed, as one text in the editor's place. */
export function ChangesPane({ slug, session, jump, vimKeys, onEdit, hrefOf }: Props) {
  const [loaded, setLoaded] = useState<Loaded>(new Map())
  const list = inTreeOrder(uncommittedPaths(session)).join('\n')
  const paths = useMemo(() => (list ? list.split('\n') : []), [list])
  const files = useMemo(() => paths.map((path) => loaded.get(path) ?? { path, note: 'Loading…' }), [paths, loaded])

  if (paths.length === 0) return <EmptyState title="No changes">Nothing here is waiting to be committed.</EmptyState>
  return (
    <>
      {paths.map((path) => (
        <LoadedFile key={path} slug={slug} session={session} path={path} onLoaded={setLoaded} />
      ))}
      <DiffBuffer
        label="Uncommitted changes"
        files={files}
        jump={jump}
        readOnly="Press Edit file to change this"
        vimKeys={vimKeys}
        header={({ path, from, counts, canEdit }) => (
          <>
            <span {...stylex.props(styles.title)}>
              <span {...stylex.props(shared.truncate)}>{from ? `${from} → ${path}` : path}</span>
              {counts && <LineCounts {...counts} />}
            </span>
            {canEdit && (
              <LinkButton size="sm" variant="ghost" aria-label={`Edit file ${path}`} href={hrefOf(path)} onFollow={() => onEdit(path)}>
                Edit file
              </LinkButton>
            )}
          </>
        )}
        below={({ path, images }) => images && <ImageDiff path={path} {...images} />}
      />
    </>
  )
}

type FileProps = { slug: string; session: SessionView; path: string; onLoaded: Dispatch<SetStateAction<Loaded>> }

/** Reads one file for the text; draws nothing itself. */
function LoadedFile({ slug, session, path, onLoaded }: FileProps) {
  const { change, before, after, counts, images, isUnchanged, isBinary, error } = useFileChange(slug, session, path, { withImages: true })
  const from = change?.from
  const isSettled = !change
  const canEdit = session.files.some((f) => f.path === path)
  const message = error?.message

  const read = useCallback((): BufferFile => {
    const file = { path, from, counts, canEdit }
    if (isSettled) return { ...file, note: 'Nothing changes in this file. The commit records how its conflict was settled.' }
    if (message) return { ...file, note: `Couldn't load this file: ${message}` }
    if (from && isUnchanged) return { ...file, note: 'Moved without other changes.' }
    // The empty line is the space below them.
    if (images) return { ...file, images, note: '' }
    if (isBinary) return { ...file, note: "This isn't a text file, so its changes can't be shown here." }
    if (before === undefined || after === undefined) return { ...file, note: 'Loading…' }
    if (before === after) return { ...file, note: 'This file is empty.' }
    if (!counts) return { ...file, note: 'Too much changed in this file to show here.' }
    return { ...file, before, after }
  }, [path, from, counts, canEdit, isSettled, images, isUnchanged, isBinary, message, before, after])

  useEffect(() => onLoaded((old) => new Map(old).set(path, read())), [onLoaded, path, read])
  return null
}
