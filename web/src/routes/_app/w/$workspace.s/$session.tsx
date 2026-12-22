import { createFileRoute, redirect } from '@tanstack/react-router'

import { rememberEditing } from '@/lib/editing'

/** Links from when each session had an address of its own. */
export const Route = createFileRoute('/_app/w/$workspace/s/$session')({
  validateSearch: (search: Record<string, unknown>): { file?: string } => ({
    file: typeof search.file === 'string' ? search.file : undefined,
  }),
  beforeLoad: ({ params, search }) => {
    rememberEditing(params.workspace, true)
    throw redirect({ to: '/w/$workspace', params: { workspace: params.workspace }, search, replace: true })
  },
})
