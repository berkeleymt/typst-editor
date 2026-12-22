import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useRef } from 'react'
import { Button as Pressable } from 'react-aria-components'

import { ApiError, commitSession, mainQuery, type SessionView, sessionQuery } from '@/lib/api'
import type { BrokenDocument } from '@/lib/generated/BrokenDocument'
import { useBrokenDocuments } from '@/lib/use-broken-documents'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Button } from '@/ui/button'
import { Checkbox } from '@/ui/choice'
import { EmptyState } from '@/ui/feedback'
import { TextField } from '@/ui/field'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { PaneHeader } from '@/ui/pane'
import { shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, radius, text } from '@/ui/tokens.stylex'
import { LineCounts } from './line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  files: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  form: { display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0, padding: 12, borderTopWidth: 1, borderColor: color.line },
  error: { color: color.bad },
  checking: { color: color.ink3, fontSize: text.small },
  broken: { display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 200, overflowY: 'auto', flexShrink: 0, padding: 8, borderRadius: radius.control, backgroundColor: color.warnSoft },
  brokenTitle: { paddingInline: 4, color: color.warn, fontWeight: 550 },
  document: { display: 'flex', flexDirection: 'column', width: '100%', paddingBlock: 4, paddingInline: 4, borderRadius: radius.inner, textAlign: 'start', overflowWrap: 'anywhere' },
  documentHovered: { backgroundColor: color.hover },
  why: { color: color.ink2, fontSize: text.small },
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
  onCommitted: () => void
  onOpenAt: (path: string, line: number | null) => void
}

/** Everything that isn't on the default branch yet, in the sidebar; the files you tick go there as one commit. */
export function ChangesPanel({ heading, slug, session, branch, changes, renames, isSaving, form, onForm, messageFocus, selected, onSelect, onCommitted, onOpenAt }: Props) {
  const queryClient = useQueryClient()
  const { typed, left } = form
  const setLeft = (left: Set<string>) => onForm((old) => ({ ...old, left }))
  const tick = (paths: string[], isTicked: boolean) => setLeft(isTicked ? new Set([...left].filter((path) => !paths.some((p) => p === path || renames.get(p) === path))) : new Set([...left, ...paths]))

  const clashing = new Set(session.conflicts.map((c) => c.path))
  const paths = uncommittedPaths(session)
  const notes = new Map<string, string>()
  for (const { path, from } of session.changes) if (from) notes.set(path, `Was ${from}`)
  // Settled by taking the branch's version: nothing changes, but the commit records it.
  for (const path of session.settled) if (!changes.has(path)) notes.set(path, `Same as ${branch}, conflict settled`)
  for (const path of clashing) notes.set(path, 'Settle its conflict first')
  const allowed = paths.filter((path) => !clashing.has(path))
  // Someone else can rename a file after it was unticked.
  const isLeft = (path: string) => left.has(path) || left.has(renames.get(path) ?? path)
  const picked = allowed.filter((path) => !isLeft(path))
  const suggested = picked.length === 1 ? `Update ${nameOf(picked[0])}` : `Update ${countOf(picked.length)}`

  const version = [session.base_commit, ...session.files.filter((f) => picked.includes(f.path)).map((f) => f.blob)].join()
  const { text: draft } = useDraftedDescription({ slug, session: session.id, paths: typed === null ? picked : [], version })
  const message = typed ?? draft ?? ''
  const { broken, isWaiting, findsMore } = useBrokenDocuments({ slug, session: session.id, paths: picked, version, isSaving })

  const commit = useMutation({
    mutationFn: async () => ((await findsMore()) ? null : commitSession(slug, session.id, message.trim() || suggested, picked)),
    onSuccess: (committed) => {
      if (!committed) return
      const { commit } = committed
      onForm(emptyForm)
      onCommitted()
      if (commit) toast({ tone: 'ok', title: `Committed to ${branch}`, detail: countOf(picked.length) })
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
        <EmptyState title={isSaving ? 'Saving…' : 'No changes'}>{isSaving ? 'What you typed shows up here in a moment.' : `Everything here is on ${branch}.`}</EmptyState>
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
      <div ref={formRef} {...stylex.props(styles.form)}>
        <TextField
          label="What changed"
          hint={typed === null && draft ? 'Drafted for you. Edit it as you like.' : undefined}
          multiline
          placeholder={suggested}
          value={message}
          onChange={(typed) => onForm((old) => ({ ...old, typed }))}
        />
        {commit.error && (
          <p role="alert" {...stylex.props(styles.error)}>
            {conflicts
              ? `Nothing was committed. Also changed on ${branch}, in ways that don't combine: ${conflicts.join(', ')}.`
              : `Couldn't commit: ${commit.error.message}`}
          </p>
        )}
        {broken.length > 0 && <Broken documents={broken} onOpenAt={onOpenAt} />}
        {isWaiting && <p {...stylex.props(styles.checking)}>Checking the files this affects…</p>}
        <Button variant="primary" isDisabled={picked.length === 0} isPending={commit.isPending} onPress={() => commit.mutate()}>
          {broken.length > 0 ? 'Commit anyway' : `Commit ${countOf(picked.length)} to ${branch}`}
        </Button>
      </div>
    </section>
  )
}

function Broken({ documents, onOpenAt }: { documents: BrokenDocument[]; onOpenAt: Props['onOpenAt'] }) {
  const title = documents.length === 1 ? 'This breaks a file that works now' : `This breaks ${documents.length} files that work now`
  return (
    <div role="alert" {...stylex.props(styles.broken)}>
      <p {...stylex.props(styles.brokenTitle)}>{title}</p>
      <ul aria-label="Files this breaks">
        {documents.map(({ path, error }) => {
          // Not a file here, like one of a package from Typst Universe.
          const isElsewhere = !error.path || error.path.startsWith('@')
          const where = [error.path !== path && error.path, error.line && `line ${error.line}`].filter(Boolean).join(', ')
          return (
            <li key={path}>
              <Pressable
                onPress={() => isElsewhere ? onOpenAt(path, null) : onOpenAt(error.path ?? path, error.line)}
                className={(s) => stylex.props(styles.document, s.isHovered && styles.documentHovered, s.isFocusVisible && shared.focusInset).className ?? ''}
              >
                <span>{path}</span>
                <span {...stylex.props(styles.why)}>
                  {where && `${where}: `}
                  {error.message}
                </span>
              </Pressable>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function FileCounts({ slug, session, path, isOpen }: { slug: string; session: SessionView; path: string; isOpen: boolean }) {
  const size = session.files.find((f) => f.path === path)?.size ?? 0
  const { counts } = useFileChange(slug, session, path, { enabled: isOpen || size <= MAX_COUNTED_BYTES })
  return counts && <LineCounts {...counts} />
}
