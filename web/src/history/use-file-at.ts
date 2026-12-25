import { useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { ChangedFile } from '@/lib/api'
import type { BufferFile, FrozenText } from '@/lib/diff-buffer'
import { countLines } from '@/lib/diff-rows'
import type { Shown } from '@/lib/excerpts'
import { type Content, contentQuery, filesAtQuery, type LogEntry } from '@/lib/history'
import { imageOf, isSame } from '@/lib/images'
import { MAX_COUNTED_BYTES } from '@/workspace/changes-panel'
import { isImage } from '@/workspace/source'

export type FinishedFile = BufferFile<FrozenText>

/** Where a file is in an entry, and where its text before that is. An entry's file that settled a conflict, or was only saved, is shown whole (`isWhole`). */
export function sidesOf(entry: LogEntry, file: ChangedFile) {
  const isWhole = entry.kind === 'saved' || !!entry.resolved?.paths.includes(file.path)
  const parent = entry.kind === 'commit' && file.kind !== 'added' ? entry.parent : null
  return {
    isWhole,
    before: parent === null ? null : { path: file.kind === 'renamed' ? file.from : file.path, commit: parent },
    now: !isWhole && file.kind === 'deleted' ? null : { path: file.path, commit: entry.id },
  }
}

type Id = FrozenText['id'] & { commit: string }

/** The editor has no carriage returns. One in the middle of a line stays, as a change is reverted by its lines on the server. */
const textAt = (id: Id, content: Content | undefined): Shown<FrozenText> => ({ id, excerpts: 'all', text: content?.kind === 'text' ? content.text.replace(/\r+\n/g, '\n') : '' })

/** The files of an entry whose lines are only counted once they are opened, as they are large or images; null until that is known. */
export function useUncounted(slug: string, entry: LogEntry, files: ChangedFile[]): Set<string> | null {
  const parent = entry.kind === 'commit' ? entry.parent : null
  const now = useQuery({ ...filesAtQuery(slug, entry.id), enabled: entry.kind === 'commit' })
  const old = useQuery({ ...filesAtQuery(slug, parent ?? ''), enabled: parent !== null })
  const isLoading = now.isLoading || old.isLoading
  return useMemo(() => {
    if (isLoading) return null
    const [after, before] = [now.data, old.data].map((data) => new Map(data?.files.map(({ path, size }) => [path, size])))
    const isUncounted = (file: ChangedFile) => {
      const size = Math.max(after.get(file.path) ?? 0, before.get(file.kind === 'renamed' ? file.from : file.path) ?? 0)
      return entry.kind === 'saved' || isImage(file.path) || size > MAX_COUNTED_BYTES
    }
    return new Set(files.filter(isUncounted).map(({ path }) => path))
  }, [entry.kind, files, isLoading, now.data, old.data])
}

/** What to show of a file of an entry, which is only read here; `isRead` is whether to load it yet. */
export function useFileAt(slug: string, entry: LogEntry, file: ChangedFile, isRead = true): FinishedFile {
  const { isWhole, before, now } = useMemo(() => sidesOf(entry, file), [entry, file])
  const { path } = file
  const old = useQuery({ ...contentQuery(slug, before?.commit ?? '', before?.path ?? ''), enabled: isRead && !!before })
  const next = useQuery({ ...contentQuery(slug, now?.commit ?? '', now?.path ?? ''), enabled: isRead && !!now })
  const message = (old.error ?? next.error)?.message
  return useMemo((): FinishedFile => {
    const id = (now ?? before)!
    const noted = (note: string): FinishedFile => ({ path, kind: 'note', note, id })
    if (message) return noted(`Couldn't load this file: ${message}`)
    if ((before && !old.data) || (now && !next.data)) return { ...noted('Loading…'), isLoading: true }
    const [was, is] = [before && textAt(before, old.data), now && textAt(now, next.data)]
    const counts = old.data?.kind === 'binary' || next.data?.kind === 'binary' ? undefined : countLines(was?.text ?? '', is?.text ?? '')
    if (isWhole && next.data?.kind === 'missing') return { ...noted('The file was deleted.'), counts }
    if (!isWhole && file.kind === 'renamed' && isSame(old.data, next.data)) return { ...noted('Moved without other changes.'), counts }
    const images = { before: before && !isWhole ? imageOf(old.data, before.path) : null, after: now && imageOf(next.data, path) }
    // The empty line is the space below them.
    if ((images.before || !before || isWhole) && (images.after || !now)) return { ...noted(''), images }
    if (isWhole ? next.data?.kind === 'binary' : !counts) return noted(isWhole ? "This isn't a text file, so it can't be shown here." : "This isn't a text file, so its changes can't be shown here.")
    if (isWhole && is) return { path, counts: entry.kind === 'commit' ? counts : undefined, kind: 'same', now: is }
    if (!was?.text && !is?.text) return { ...noted('This file is empty.'), counts }
    if (was && is) return was.text === is.text ? { ...noted('Only the line endings changed.'), counts } : { path, counts, kind: 'changed', before: was, now: is }
    return is ? { path, counts, kind: 'added', now: is } : { path, counts, kind: 'deleted', before: was! }
  }, [entry.kind, path, file, isWhole, before, now, old.data, next.data, message])
}
