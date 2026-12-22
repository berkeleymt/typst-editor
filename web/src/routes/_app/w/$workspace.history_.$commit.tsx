import { createFileRoute, redirect } from '@tanstack/react-router'

/** Where a commit's files were before the whole editor could show them. */
export const Route = createFileRoute('/_app/w/$workspace/history_/$commit')({
  beforeLoad: ({ params: { workspace, commit }, search }) => {
    const { file } = search as { file?: string }
    throw redirect({ to: '/w/$workspace', params: { workspace }, search: { at: commit, file }, replace: true })
  },
})
