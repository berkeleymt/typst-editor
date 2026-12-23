import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { SessionView } from '@/lib/api'
import { countLines } from '@/lib/diff-rows'
import { type Content, sessionContentQuery } from '@/lib/history'
import { imageOf, isSame } from '@/lib/images'
import { isImage } from './source'

/** The changed files, then those whose conflict was settled without changing them. */
export const uncommittedPaths = ({ changes, settled }: SessionView) => [...new Set([...changes.map((c) => c.path), ...settled])]

/**
 * A changed file's text before the session and now; undefined until read, and for a file that isn't text.
 * Images are only read if asked for.
 */
export function useFileChange(slug: string, session: SessionView, path: string, { enabled = true, withImages = false } = {}) {
  const change = session.changes.find((c) => c.path === path)
  const blob = session.files.find((f) => f.path === path)?.blob ?? ''
  const oldPath = change?.kind === 'renamed' ? change.from : path
  const isRead = enabled && !!change && (withImages || !isImage(path))
  const base = useQuery({
    ...sessionContentQuery(slug, session.id, 'base', oldPath, session.base_commit),
    enabled: isRead && change.kind !== 'added',
    placeholderData: keepPreviousData,
  })
  const current = useQuery({
    ...sessionContentQuery(slug, session.id, 'files', path, blob),
    enabled: isRead && change.kind !== 'deleted',
    placeholderData: keepPreviousData,
  })
  // A query keeps its last data also once there is no such side any more.
  const old = change?.kind === 'added' ? undefined : base.data
  const now = change?.kind === 'deleted' ? undefined : current.data
  const before = change?.kind === 'added' ? '' : textOf(old)
  const after = change?.kind === 'deleted' ? '' : textOf(now)
  const images = useMemo(() => {
    const [before, after] = [imageOf(old, oldPath), imageOf(now, path)]
    const isWhole = (change?.kind === 'added' || before) && (change?.kind === 'deleted' || after)
    return isWhole && (before || after) ? { before, after } : undefined
  }, [old, now, change?.kind, oldPath, path])
  const counts = useMemo(() => (before === undefined || after === undefined || isImage(path) ? null : countLines(before, after)), [before, after, path])
  return {
    change,
    before,
    after,
    counts,
    images,
    isUnchanged: useMemo(() => isSame(old, now), [old, now]),
    isBinary: (isImage(path) && !withImages) || old?.kind === 'binary' || now?.kind === 'binary',
    isLoading: base.isLoading || current.isLoading,
    error: base.error ?? current.error,
  }
}

function textOf(content: Content | undefined) {
  if (content?.kind === 'missing') return ''
  return content?.kind === 'text' ? content.text : undefined
}
