import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useRef } from 'react'

import { ApiError, commitSession, mainQuery, type SessionView, sessionQuery } from '@/lib/api'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Button } from '@/ui/button'
import { Checkbox } from '@/ui/choice'
import { Banner, EmptyState } from '@/ui/feedback'
import { TextField } from '@/ui/field'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { Check } from '@/ui/icons'
import { PaneHeader } from '@/ui/pane'
import { toast } from '@/ui/toast'
import { color } from '@/ui/tokens.stylex'
import { LineCounts } from './line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  files: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  form: { display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0, padding: 12, borderTopWidth: 1, borderColor: color.line },
  error: { color: color.bad },
})

const nameOf = (path: string) => path.split('/').at(-1)!
const countOf = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`

/** A larger file's lines are only counted once it is opened. */
const MAX_COUNTED_BYTES = 1024 * 1024

export type CommitForm = {
  /** Null until something is typed; a draft never replaces what was. */
  typed: string | null
  /** What was unticked, so that a file that changes later is ticked. */
  left: Set<string>
}
export const emptyForm: CommitForm = { typed: null, left: new Set() }

type Props = {
  heading: ReactNode
  slug: string
  session: SessionView
  branch: string
  changes: Map<string, ChangeKind>
  /** The old path of each moved file. */
  renames: Map<string, string>
  /** Something typed isn't in `session` yet. */
  isSaving: boolean
  form: CommitForm
  onForm: Dispatch<SetStateAction<CommitForm>>
  /** Focuses the message; a new object focuses it again. */
  messageFocus: object | null
  /** The file whose changes are open. */
  selected: string | null
  onSelect: (path: string) => void
  onResolve: () => void
  onCommitted: () => void
}

/** The session's uncommitted files, and which of them the next commit takes. */
export function picksOf(session: SessionView, renames: ReadonlyMap<string, string>, left: ReadonlySet<string>) {
  const clashing = new Set(session.conflicts.map((c) => c.path))
  const paths = uncommittedPaths(session)
  const allowed = paths.filter((path) => !clashing.has(path))
  // Someone else can rename a file after it was unticked.
  const isLeft = (path: string) => left.has(path) || left.has(renames.get(path) ?? path)
  const picked = allowed.filter((path) => !isLeft(path))
  const version = [session.base_commit, ...session.files.filter((f) => picked.includes(f.path)).map((f) => f.blob)].join()
  return { paths, clashing, allowed, picked, version }
}

/** Everything that isn't on the default branch yet, in the sidebar; the files you tick go there as one commit. */
export function ChangesPanel({ heading, slug, session, branch, changes, renames, isSaving, form, onForm, messageFocus, selected, onSelect, onResolve, onCommitted }: Props) {
  const queryClient = useQueryClient()
  const { typed, left } = form
  const setLeft = (left: Set<string>) => onForm((old) => ({ ...old, left }))
  const tick = (paths: string[], isTicked: boolean) => setLeft(isTicked ? new Set([...left].filter((path) => !paths.some((p) => p === path || renames.get(p) === path))) : new Set([...left, ...paths]))

  const { paths, clashing, allowed, picked, version } = picksOf(session, renames, left)
  const notes = new Map<string, string>()
  for (const { path, from } of session.changes) if (from) notes.set(path, `Was ${from}`)
  // Settled by taking the branch's version: nothing changes, but the commit records it.
  for (const path of session.settled) if (!changes.has(path)) notes.set(path, `Same as ${branch}, conflict settled`)
  for (const path of clashing) notes.set(path, 'Resolve its conflict first')
  const suggested = picked.length === 1 ? `Update ${nameOf(picked[0])}` : `Update ${countOf(picked.length)}`

  const { text: draft } = useDraftedDescription({ slug, session: session.id, paths: typed === null ? picked : [], version })
  const message = typed ?? draft ?? ''

  const commit = useMutation({
    mutationFn: ({ picked }: { picked: string[]; rest: number }) => commitSession(slug, session.id, message.trim() || suggested, picked),
    onSuccess: ({ commit }, { picked, rest }) => {
      onForm(emptyForm)
      onCommitted()
      if (commit) toast({ tone: 'ok', title: `Committed to ${branch}`, detail: rest === 0 ? `You're done: everything here is on ${branch}.` : `${countOf(picked.length)}. ${rest} more still to commit.` })
      else toast({ tone: 'ok', title: 'Nothing to commit', detail: `${branch} already has these changes.` })
    },
    // Also after a failure: what stopped it, like a new conflict, shows once this is read again.
    onSettled: () =>
      Promise.all([queryClient.invalidateQueries(sessionQuery(slug, session.id)), queryClient.invalidateQueries(mainQuery(slug))]),
  })
  const conflicts = commit.error instanceof ApiError ? commit.error.body?.conflicts : undefined

  const formRef = useRef<HTMLDivElement>(null)
  const isEmpty = paths.length === 0
  useEffect(() => {
    if (messageFocus && !isEmpty) formRef.current?.querySelector('textarea')?.focus()
  }, [messageFocus, isEmpty])

  if (isEmpty) {
    return (
      <section aria-label="Changes" {...stylex.props(styles.root)}>
        <PaneHeader flush bare title={heading} />
        <EmptyState icon={isSaving ? undefined : <Check size={20} />} title={isSaving ? 'Saving…' : `Everything is on ${branch}`}>{isSaving ? 'What you typed shows up here in a moment.' : 'What you change next shows up here.'}</EmptyState>
      </section>
    )
  }
  return (
    <section aria-label="Changes" {...stylex.props(styles.root)}>
      <div role="group" aria-label="Files to commit" {...stylex.props(styles.files)}>
        <FileTree
          title="Changed files"
          heading={heading}
          actions={
            <Checkbox
              quiet
              aria-label="All files"
              isSelected={picked.length > 0 && picked.length === allowed.length}
              isIndeterminate={picked.length > 0 && picked.length < allowed.length}
              isDisabled={allowed.length === 0}
              onChange={(isTicked) => tick(allowed, isTicked)}
            />
          }
          tight
          bare
          files={paths}
          selected={selected ?? undefined}
          changes={changes}
          renames={renames}
          notes={notes}
          ticks={{ ticked: new Set(picked), disabled: clashing, onChange: tick }}
          details={(path) => <FileCounts slug={slug} session={session} path={path} isOpen={path === selected} />}
          onSelect={onSelect}
        />
      </div>
      {clashing.size > 0 && (
        <Banner tone="warn" action={allowed.length > 0 && <Button size="sm" onPress={onResolve}>Resolve</Button>}>
          {clashing.size === 1 ? `${nameOf([...clashing][0])} was` : `${clashing.size} files were`} also changed on {branch}.
        </Banner>
      )}
      <div ref={formRef} {...stylex.props(styles.form)}>
        {allowed.length > 0 && (
          <TextField
            label="What changed"
            hint={typed === null && draft ? 'Drafted for you. Edit it as you like.' : undefined}
            multiline
            placeholder={suggested}
            value={message}
            onChange={(typed) => onForm((old) => ({ ...old, typed }))}
          />
        )}
        {commit.error && (
          <p role="alert" {...stylex.props(styles.error)}>
            {conflicts
              ? `Nothing was committed. Also changed on ${branch}, in ways that don't combine: ${conflicts.join(', ')}.`
              : `Couldn't commit: ${commit.error.message}`}
          </p>
        )}
        {allowed.length > 0 ? (
          <Button variant="primary" isDisabled={picked.length === 0} isPending={commit.isPending} onPress={() => commit.mutate({ picked, rest: paths.length - picked.length })}>
            Commit {countOf(picked.length)} to {branch}
          </Button>
        ) : (
          <Button variant="primary" onPress={onResolve}>
            Resolve {clashing.size === 1 ? 'conflict' : 'conflicts'}
          </Button>
        )}
      </div>
    </section>
  )
}

function FileCounts({ slug, session, path, isOpen }: { slug: string; session: SessionView; path: string; isOpen: boolean }) {
  const size = session.files.find((f) => f.path === path)?.size ?? 0
  const { counts } = useFileChange(slug, session, path, { enabled: isOpen || size <= MAX_COUNTED_BYTES })
  return counts && <LineCounts {...counts} />
}
