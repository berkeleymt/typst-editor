import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useState } from 'react'

import { ApiError, startSession, workspaceQuery } from '@/lib/api'
import type { ChangedLines } from '@/lib/diff-rows'
import { restoreFile, restoreWorkspace, seenQuery, undoInFile } from '@/lib/history'
import type { Unsettled } from '@/lib/generated/Unsettled'
import { Button } from '@/ui/button'
import { ConfirmDialog } from '@/ui/dialog'
import { toast } from '@/ui/toast'

/** A version of one file, or of the whole workspace. `of` is the file's name in the entry, if `commit` has it under another. */
export type Target = { path?: string; of?: string; commit: string }
/** What a commit did to a file, or one `change` of it. A file that it added goes away. */
export type Undo = { path: string; commit: string; change?: ChangedLines; wasAdded?: boolean }

const nameOf = (path: string) => path.split('/').at(-1)

/** Why a restore was refused, if it is that the files changed since the version was opened. `into` is the file it is about now. */
type Newer = { files: { path: string; edited_by: string[] }[]; into?: string }

function newerThan(error: unknown): Newer | null {
  if (!(error instanceof ApiError) || error.status !== 409 || !error.body?.changed) return null
  return { files: error.body.changed, into: error.body.path }
}

const list = (names: string[]) => new Intl.ListFormat('en').format(names)

function describe({ files }: Newer): string {
  const people = list([...new Set(files.flatMap((file) => file.edited_by))])
  const what = files.length > 3 ? `${files.length} files` : list(files.map((file) => file.path))
  return `${what} changed since you opened this version${people && `, with edits by ${people}`}. Restoring replaces that text for everyone. It stays in the history as a saved copy.`
}

type Props = {
  slug: string
  /** The entry being looked at. */
  entry: string
  /** Opens the list of uncommitted changes, with the file behind it if there is one. */
  onOpenChanges: (path?: string) => void
  /** Opens a file at a conflict in it. */
  onOpenConflict: (conflict: Unsettled) => void
}

function question(target: Target, newer?: Newer) {
  const confirm = target.path ? 'Restore file' : 'Restore workspace'
  if (newer) return { title: 'Replace newer edits?', description: describe(newer), confirm }
  if (target.path)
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
export function useRestore({ slug, entry, onOpenChanges, onOpenConflict }: Props): { restore?: (target: Target) => void; undo?: (what: Undo) => void; isRestoring: boolean; dialog: ReactNode } {
  const queryClient = useQueryClient()
  const { data: workspace } = useQuery(workspaceQuery(slug))
  // What the files were when this version was opened, which later edits are told by.
  const opened = useQuery({ ...seenQuery(slug, workspace?.sessions[0]?.id, entry), enabled: !!workspace })
  // By file, as edits to the version's other files are still later ones after restoring one.
  const [restored, setRestored] = useState<ReadonlyMap<string, string>>(new Map())
  const [asked, setAsked] = useState<{ target: Target; newer?: Newer } | null>(null)
  const [isAsking, setAsking] = useState(false)

  const ask = (target: Target, newer?: Newer) => {
    setAsked({ target, newer })
    setAsking(true)
  }

  const refresh = () => Promise.all(['log', 'workspace', 'session'].map((key) => queryClient.invalidateQueries({ queryKey: [key, slug] })))

  const done = async (title: string, file?: string) => {
    toast({
      tone: 'ok',
      title,
      detail: 'Commit to add it to main.',
      action: { label: 'Open Changes', run: () => onOpenChanges(file) },
    })
    await refresh()
  }

  const undo = useMutation({
    mutationFn: async ({ path, commit, change }: Undo) => {
      const { id } = await startSession(slug)
      return undoInFile(slug, id, { path, commit, change })
    },
    onSuccess: async ({ path, changed, conflict }, { wasAdded }) => {
      if (conflict) {
        toast({
          tone: 'ok',
          stays: true,
          title: `${nameOf(path)} has a conflict to fix`,
          detail: conflict.kind === 'markers' ? 'It was edited in the same place later, so both versions are in the file.' : 'It was changed later. Choose which version to keep.',
          action: { label: 'Open it', run: () => onOpenConflict(conflict) },
        })
        await refresh()
      } else if (changed) await done(`Undid the change to ${nameOf(path)}`, wasAdded ? undefined : path)
      else toast({ tone: 'ok', title: `Already undone in ${nameOf(path)}` })
    },
    onError: (error) => {
      toast({ tone: 'bad', title: "Couldn't undo this change", detail: error.message })
    },
  })

  const run = useMutation({
    mutationFn: async ({ target, isAware, into }: { target: Target; isAware: boolean; into?: string }) => {
      const { id } = await startSession(slug)
      const file = target.of ?? target.path ?? ''
      // If that couldn't be read, all that differs from the version counts as newer, so nothing is replaced unasked.
      const seen = isAware ? undefined : (restored.get(file) ?? opened.data ?? target.commit)
      if (target.path) {
        const { path, open_commit } = await restoreFile(slug, id, { path: target.path, into, of: { commit: entry, path: file }, commit: target.commit, seen })
        if (open_commit) setRestored((before) => new Map(before).set(file, open_commit))
        return path
      }
      await restoreWorkspace(slug, id, { commit: target.commit, seen })
      return undefined
    },
    onSuccess: (file) => done(file ? `Restored ${nameOf(file)}` : 'Restored the whole workspace', file),
    onError: (error, { target }) => {
      const newer = newerThan(error)
      if (newer) ask(target, newer)
      else toast({ tone: 'bad', title: "Couldn't restore this version", detail: error.message })
    },
  })

  const dialog = asked && (
    <ConfirmDialog
      isOpen={isAsking}
      onOpenChange={setAsking}
      {...question(asked.target, asked.newer)}
      onConfirm={() => run.mutate({ target: asked.target, isAware: !!asked.newer, into: asked.newer?.into })}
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

/** Puts back a file that is open as it was at the commit `entry`. Nothing for people who can only view. */
export function RestoreOpenFile({ path, isDisabled, ...props }: Props & { path: string; isDisabled: boolean }) {
  const { restore, isRestoring, dialog } = useRestore(props)
  if (!restore) return null
  return (
    <>
      <Button size="sm" isDisabled={isDisabled || isRestoring} onPress={() => restore({ path, commit: props.entry })}>
        Restore file
      </Button>
      {dialog}
    </>
  )
}
