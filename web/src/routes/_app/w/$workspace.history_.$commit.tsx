import { createFileRoute, redirect } from '@tanstack/react-router'

import { lastShown } from '@/workspace/use-file-tabs'

/** Links from when an old version was a screen of its own. */
export const Route = createFileRoute('/_app/w/$workspace/history_/$commit')({
  validateSearch: (search: Record<string, unknown>): { file?: string } => ({
    file: typeof search.file === 'string' && search.file ? search.file : undefined,
  }),
  beforeLoad: ({ params: { workspace, commit }, search }) => {
    throw redirect({ to: '/w/$workspace', params: { workspace }, search: { file: lastShown(workspace), history: commit, old: search.file }, replace: true })
  },
})
