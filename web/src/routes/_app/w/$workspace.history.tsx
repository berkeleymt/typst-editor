import { createFileRoute, redirect } from '@tanstack/react-router'

import type { HistoryFilter } from '@/lib/history'
import { lastShown } from '@/workspace/use-file-tabs'

const word = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** Links from when the history was a screen of its own. */
export const Route = createFileRoute('/_app/w/$workspace/history')({
  validateSearch: (search: Record<string, unknown>): HistoryFilter & { entry?: string } => ({
    path: word(search.path),
    folder: word(search.folder),
    person: word(search.person),
    author: word(search.author),
    entry: word(search.entry),
  }),
  beforeLoad: ({ params: { workspace }, search: { entry, ...filter } }) => {
    throw redirect({ to: '/w/$workspace', params: { workspace }, search: { file: lastShown(workspace), history: entry ?? 'latest', ...filter }, replace: true })
  },
})
