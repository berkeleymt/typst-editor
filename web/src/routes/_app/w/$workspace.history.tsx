import { createFileRoute, redirect } from '@tanstack/react-router'

/** Where the history was before it moved into the editor. */
export const Route = createFileRoute('/_app/w/$workspace/history')({
  beforeLoad: ({ params, search }) => {
    const { entry, path } = search as { entry?: string; path?: string }
    throw redirect({ to: '/w/$workspace', params, search: { commit: entry, file: path }, replace: true })
  },
})
