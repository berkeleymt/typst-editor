import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { useMemo } from 'react'

import type { SessionView } from '@/lib/api'
import { countLines } from '@/lib/diff-rows'
import { type Content, sessionContentQuery } from '@/lib/history'
import { isImage } from './source'

/** The changed files, then those whose conflict was settled without changing them. */
export const uncommittedPaths = ({ changes, settled }: SessionView) => [...new Set([...changes.map((c) => c.path), ...settled])]

/** A changed file's text before the session and now; undefined until read, and for a file that isn't text. */
export function useFileChange(slug: string, session: SessionView, path: string, { enabled = true } = {}) {
  const change = session.changes.find((c) => c.path === path)
  const blob = session.files.find((f) => f.path === path)?.blob ?? ''
  const isRead = enabled && !!change && !isImage(path)
  const base = useQuery({
    ...sessionContentQuery(slug, session.id, 'base', change?.from ?? path, session.base_commit),
    enabled: isRead && change.kind !== 'added',
    placeholderData: keepPreviousData,
  })
  const current = useQuery({
    ...sessionContentQuery(slug, session.id, 'files', path, blob),
    enabled: isRead && change.kind !== 'deleted',
    placeholderData: keepPreviousData,
  })
  const before = change?.kind === 'added' ? '' : textOf(base.data)
  const after = change?.kind === 'deleted' ? '' : textOf(current.data)
  const counts = useMemo(() => (before === undefined || after === undefined ? null : countLines(before, after)), [before, after])
  return {
    change,
    before,
    after,
    counts,
    isLoading: base.isLoading || current.isLoading,
    isBinary: isImage(path) || base.data?.kind === 'binary' || current.data?.kind === 'binary',
    error: base.error ?? current.error,
  }
}

function textOf(content: Content | undefined) {
  if (content?.kind === 'missing') return ''
  return content?.kind === 'text' ? content.text : undefined
}
