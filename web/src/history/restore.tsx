import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useNavigate, useParams } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'

import { ApiError, startSession, workspaceQuery } from '@/lib/api'
import { rememberEditing } from '@/lib/editing'
import { editsQuery, restoreFile, restoreWorkspace, type Source } from '@/lib/history'
import { ConfirmDialog } from '@/ui/dialog'
import { toast } from '@/ui/toast'

export type Target = { path: string; source: Source } | { commit: string }

type Edited = { path: string; by: string[] }

/** What others changed since the version was opened, when that is why a restore was refused. */
function editedSince(error: unknown, target: Target): Edited[] | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null
  const { edited, edited_by, path } = error.body ?? {}
  if (edited) return edited.map((file) => ({ path: file.path, by: file.edited_by.map((p) => p.name) }))
  if (edited_by && 'path' in target) return [{ path: path ?? target.path, by: edited_by.map((p) => p.name) }]
  return null
}

function describe(edited: Edited[]): string {
  const people = new Intl.ListFormat('en').format(new Set(edited.flatMap((file) => file.by)))
  const files = edited.length > 3 ? `${edited.length} files` : new Intl.ListFormat('en').format(edited.map((file) => file.path))
  return `${people} edited ${files} since you opened this version. Restoring replaces that text for everyone. It stays in the history as a saved copy.`
}

type Props = {
  slug: string
  /** The entry being looked at, and one of its files. */
  entry: string
  path?: string
  onRestored: () => void
}

/**
 * Puts versions back into the workspace's session, as uncommitted changes.
 * `restore` is missing for people who can only view.
 */
export function useRestore({ slug, entry, path, onRestored }: Props): { restore?: (target: Target) => void; isRestoring: boolean; dialog: ReactNode } {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const { owner } = useParams({ from: '/_app/$owner/$repo' })
  const { data: workspace } = useQuery(workspaceQuery(slug))
  const open = workspace?.sessions[0]?.id
  // The server's time when this version was opened, which later edits by others are told by.
  // A restore doesn't move it: edits to the version's other files are still later ones.
  const opened = useQuery({ ...editsQuery(slug, open ?? '', entry, path ?? ''), enabled: !!open && !!path })
  const [question, setQuestion] = useState<{ target: Target; edited?: Edited[] } | null>(null)
  const [isAsking, setAsking] = useState(false)

  const ask = (target: Target, edited?: Edited[]) => {
    setQuestion({ target, edited })
    setAsking(true)
  }

  const run = useMutation({
    mutationFn: async ({ target, force, into }: { target: Target; force: boolean; into?: string }) => {
      const { id } = await startSession(slug)
      // Without that time, any edit by someone else counts as later, so nothing is replaced unasked.
      const check = { as_of: opened.data?.as_of ?? new Date(0).toISOString(), force }
      if ('path' in target) {
        const { path } = await restoreFile(slug, id, { path: target.path, into, ...target.source, ...check })
        return path
      }
      await restoreWorkspace(slug, id, { commit: target.commit, ...check })
      return undefined
    },
    onSuccess: async (file) => {
      onRestored()
      toast({
        tone: 'ok',
        title: file ? `Restored ${file}` : 'Restored the whole workspace',
        detail: "It isn't on main until someone commits.",
        action: {
          label: file ? 'Open file' : 'Open workspace',
          run: () => {
            rememberEditing(slug, true)
            void navigate({ to: '/$owner/$repo/$', params: { owner, repo: slug, _splat: file } })
          },
        },
      })
      await Promise.all(['log', 'log-paths', 'workspace', 'session'].map((key) => queryClient.invalidateQueries({ queryKey: [key, slug] })))
    },
    onError: (error, { target }) => {
      const edited = editedSince(error, target)
      if (edited) ask(target, edited)
      else toast({ tone: 'bad', title: "Couldn't restore this version", detail: error.message })
    },
  })

  const isFile = !!question && 'path' in question.target
  const dialog = question && (
    <ConfirmDialog
      isOpen={isAsking}
      onOpenChange={setAsking}
      title={question.edited ? 'Replace newer edits?' : 'Restore the whole workspace?'}
      description={
        question.edited
          ? describe(question.edited)
          : 'Every file goes back to how it was in this version, for everyone editing. What it replaces stays in the history as saved copies.'
      }
      confirm={isFile ? 'Restore file' : 'Restore workspace'}
      onConfirm={() => run.mutate({ target: question.target, force: !!question.edited, into: isFile ? question.edited?.[0].path : undefined })}
    />
  )

  const canEdit = !!workspace && workspace.role !== 'view'
  return {
    restore: canEdit ? (target) => ('path' in target ? run.mutate({ target, force: false }) : ask(target)) : undefined,
    isRestoring: run.isPending || opened.isLoading,
    dialog,
  }
}
