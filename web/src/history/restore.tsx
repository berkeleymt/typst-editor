import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'

import { ApiError, startSession, workspaceQuery } from '@/lib/api'
import type { ChangedLines } from '@/lib/diff-rows'
import { editsQuery, restoreFile, restoreWorkspace, type Source, undoInFile } from '@/lib/history'
import { ConfirmDialog } from '@/ui/dialog'
import { toast } from '@/ui/toast'

export type Target = { path: string; source: Source } | { commit: string }
/** What a commit did to a file, or one `change` of it. A file that it added goes away. */
export type Undo = { path: string; commit: string; change?: ChangedLines; wasAdded?: boolean }

const nameOf = (path: string) => path.split('/').at(-1)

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
  /** Opens the list of uncommitted changes, with the file behind it if there is one. */
  onOpenChanges: (path?: string) => void
}

function question(target: Target, edited?: Edited[]) {
  const confirm = 'path' in target ? 'Restore file' : 'Restore workspace'
  if (edited) return { title: 'Replace newer edits?', description: describe(edited), confirm }
  if ('path' in target)
    return {
      title: `Restore this version of ${target.path}?`,
      description: 'The whole file goes back to this version for everyone editing, without any later edits. What it replaces stays in the history as a saved copy.',
      confirm,
    }
  return {
    title: 'Restore the whole workspace?',
    description: 'Every file goes back to how it was in this version, for everyone editing. What it replaces stays in the history as saved copies.',
    confirm,
  }
}

/**
 * Puts versions back into the workspace's session, as uncommitted changes.
 * `restore` and `undo` are missing for people who can only view.
 */
export function useRestore({ slug, entry, path, onOpenChanges }: Props): { restore?: (target: Target) => void; undo?: (what: Undo) => void; isRestoring: boolean; dialog: ReactNode } {
  const queryClient = useQueryClient()
  const { data: workspace } = useQuery(workspaceQuery(slug))
  const open = workspace?.sessions[0]?.id
  // The server's time when this version was opened, which later edits by others are told by.
  // A restore doesn't move it: edits to the version's other files are still later ones.
  const opened = useQuery({ ...editsQuery(slug, open ?? '', entry, path ?? ''), enabled: !!open && !!path })
  const [asked, setAsked] = useState<{ target: Target; edited?: Edited[] } | null>(null)
  const [isAsking, setAsking] = useState(false)

  const ask = (target: Target, edited?: Edited[]) => {
    setAsked({ target, edited })
    setAsking(true)
  }

  const done = async (title: string, file?: string) => {
    toast({
      tone: 'ok',
      title,
      detail: 'Commit to add it to main.',
      action: { label: 'Open Changes', run: () => onOpenChanges(file) },
    })
    await Promise.all(['log', 'workspace', 'session'].map((key) => queryClient.invalidateQueries({ queryKey: [key, slug] })))
  }

  const undo = useMutation({
    mutationFn: async ({ path, commit, change }: Undo) => {
      const { id } = await startSession(slug)
      return undoInFile(slug, id, { path, commit, change })
    },
    onSuccess: async ({ path, changed }, { wasAdded }) => {
      if (changed) await done(`Undid the change to ${nameOf(path)}`, wasAdded ? undefined : path)
      else toast({ tone: 'ok', title: `Already undone in ${nameOf(path)}` })
    },
    onError: (error, { path }) => {
      const overlaps = error instanceof ApiError && error.body?.overlaps
      const file = (error instanceof ApiError && error.body?.path) || path
      const detail = overlaps ? `${nameOf(file)} was edited in the same place later. Nothing was changed.` : error.message
      toast({ tone: 'bad', title: "Couldn't undo this change", detail })
    },
  })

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
    onSuccess: (file) => done(file ? `Restored ${nameOf(file)}` : 'Restored the whole workspace', file),
    onError: (error, { target }) => {
      const edited = editedSince(error, target)
      if (edited) ask(target, edited)
      else toast({ tone: 'bad', title: "Couldn't restore this version", detail: error.message })
    },
  })

  const isFile = !!asked && 'path' in asked.target
  const dialog = asked && (
    <ConfirmDialog
      isOpen={isAsking}
      onOpenChange={setAsking}
      {...question(asked.target, asked.edited)}
      onConfirm={() => run.mutate({ target: asked.target, force: !!asked.edited, into: isFile ? asked.edited?.[0].path : undefined })}
    />
  )

  const canEdit = !!workspace && workspace.role !== 'view'
  return {
    restore: canEdit ? (target) => ask(target) : undefined,
    undo: canEdit ? (what) => undo.mutate(what) : undefined,
    isRestoring: run.isPending || undo.isPending || opened.isLoading,
    dialog,
  }
}
