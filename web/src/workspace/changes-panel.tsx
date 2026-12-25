import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type Dispatch, type ReactNode, type SetStateAction, useEffect, useRef, useState } from 'react'
import { Button as Pressable, Dialog, DialogTrigger, Disclosure, DisclosurePanel, Link } from 'react-aria-components'

import { ApiError, commitSession, mainQuery, openCommit, type SessionView, sessionQuery } from '@/lib/api'
import { matches } from '@/lib/commands'
import type { BrokenDocument } from '@/lib/generated/BrokenDocument'
import { nameOf } from '@/lib/paths'
import { movedPath } from '@/lib/tree'
import { useBrokenDocuments } from '@/lib/use-broken-documents'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Button } from '@/ui/button'
import { Checkbox } from '@/ui/choice'
import { Banner, EmptyState, ErrorText } from '@/ui/feedback'
import { TextField } from '@/ui/field'
import { type ChangeKind, FileTree } from '@/ui/file-tree'
import { Check, ChevronRight, GitCommitHorizontal, TriangleAlert } from '@/ui/icons'
import { follow } from '@/ui/link'
import { Floating } from '@/ui/menu'
import { PaneHeader } from '@/ui/pane'
import { cls, shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, motion, radius, text } from '@/ui/tokens.stylex'
import { LineCounts } from '@/ui/line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', width: 'min(348px, calc(100vw - 24px))', maxHeight: 'min(620px, 80vh)', overflowX: 'hidden', overflowY: 'auto', borderRadius: radius.float, outline: 'none' },
  body: { display: 'contents' },
  heading: { display: 'flex', gap: 6 },
  count: { fontWeight: 400, color: color.ink3 },
  files: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 96 },
  form: { display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0, padding: 12, borderTopWidth: 1, borderColor: color.line },
  checking: { color: color.ink3, fontSize: text.small },
  broken: { flexShrink: 0, marginInline: -6 },
  brokenTitle: { display: 'flex', alignItems: 'center', gap: 6, width: '100%', paddingBlock: 4, paddingInline: 6, borderRadius: radius.control, textAlign: 'start' },
  hovered: { backgroundColor: color.hover },
  warn: { flexShrink: 0, color: color.warn },
  chevron: { flexShrink: 0, color: color.ink3, transitionProperty: 'rotate', transitionDuration: motion.quick },
  chevronOpen: { rotate: '90deg' },
  errors: { maxHeight: 240, overflowY: 'auto' },
  cause: { display: 'flex', flexDirection: 'column', gap: 2, width: '100%', paddingBlock: 6, paddingInlineStart: 27, paddingInlineEnd: 6, borderRadius: radius.control, textAlign: 'start', overflowWrap: 'anywhere', cursor: 'default' },
  place: { color: color.accentText, fontSize: text.small },
  stops: { color: color.ink3, fontSize: text.small },
})

const countOf = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`

/** A larger file's lines are only counted once it is opened. */
const MAX_COUNTED_BYTES = 1024 * 1024

export type CommitForm = {
  /** Null until something is typed; a draft never replaces what was. */
  typed: string | null
  /** What was unticked, so that a file that changes later is ticked. */
  left: Set<string>
  /** Old paths of unticked files that moved. Their deletion is left out, but not a new file with that name. */
  leftBehind: Set<string>
}
export const emptyForm: CommitForm = { typed: null, left: new Set(), leftBehind: new Set() }

type Props = {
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
  /** The file whose changes are open. */
  selected: string | null
  onSelect: (path: string) => void
  /** The address of a file's changes. */
  hrefOf: (path: string) => string
  onResolve: () => void
  /** What settling the conflicts starts with. */
  resolveLabel: string
  onCommitted: () => void
  /** Nothing was committed yet, since that would break files not listed so far. The list may have been closed since. */
  onHeld: () => void
  onOpenAt: (path: string, line: number | null) => void
  hrefAt: (path: string, line: number | null) => string
}

/** The session's uncommitted files, and which of them the next commit takes. */
export function picksOf(session: SessionView, renames: ReadonlyMap<string, string>, { left, leftBehind }: CommitForm) {
  const clashing = new Set([...session.conflicts, ...session.unsettled].map((c) => c.path))
  const paths = uncommittedPaths(session)
  const allowed = paths.filter((path) => !clashing.has(path))
  const deleted = new Set(session.changes.filter((c) => c.kind === 'deleted').map((c) => c.path))
  const isLeft = (path: string) => {
    // Someone else can rename a file after it was unticked.
    const old = renames.get(path)
    return left.has(path) || (deleted.has(path) && leftBehind.has(path)) || (!!old && (left.has(old) || leftBehind.has(old)))
  }
  const picked = allowed.filter((path) => !isLeft(path))
  return { paths, clashing, allowed, picked }
}

/** The form once `from`, a file or a folder, is named `to`. The changes can be those from before that or after. */
export function formAfterMove({ changes }: SessionView, form: CommitForm, from: string, to: string): CommitForm {
  const kinds = new Map(changes.map((c) => [c.path, c.kind]))
  const left = new Set<string>()
  const leftBehind = new Set(form.leftBehind)
  for (const path of form.left) {
    const moved = movedPath(path, from, to)
    // A folder's deleted files stay where they were. One that has a file at its new path isn't deleted but moved.
    const isDeleted = kinds.get(path) === 'deleted' && (kinds.get(moved) ?? 'deleted') === 'deleted'
    left.add(isDeleted ? path : moved)
    if (!isDeleted && moved !== path) leftBehind.add(path)
  }
  return { ...form, left, leftBehind }
}

const labelOf = (count: number) => (count === 0 ? 'Uncommitted changes' : `${count} uncommitted ${count === 1 ? 'change' : 'changes'}`)

/** How much isn't on the default branch yet; opens the list of it. Not there while nothing is, unless the list is open. */
export function ChangesMenu({ count, isOpen, onOpenChange, ...panel }: Props & { count: number; isOpen: boolean; onOpenChange: (isOpen: boolean) => void }) {
  if (count === 0 && !isOpen) return null
  return (
    <DialogTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
      <Button size="sm">
        <GitCommitHorizontal size={14} />
        {labelOf(count)}
      </Button>
      <Floating placement="bottom end">
        <Dialog aria-label="Changes" className={cls(styles.root)}>
          {/* A checkbox keeps the keys pressed on it to itself, Escape too. */}
          <div onKeyDownCapture={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && onOpenChange(false)} {...stylex.props(styles.body)}>
            <ChangesPanel {...panel} />
          </div>
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}

/** The files you tick go to the default branch as one commit. */
function ChangesPanel({ slug, session, branch, changes, renames, isSaving, form, onForm, selected, onSelect, hrefOf, onResolve, resolveLabel, onCommitted, onHeld, onOpenAt, hrefAt }: Props) {
  const queryClient = useQueryClient()
  const { typed } = form
  const tick = (paths: string[], isTicked: boolean) =>
    onForm((old) => {
      const origins = paths.flatMap((path) => renames.get(path) ?? [])
      if (!isTicked) return { ...old, left: new Set([...old.left, ...paths]), leftBehind: new Set([...old.leftBehind, ...origins]) }
      const without = (left: Set<string>) => new Set([...left].filter((path) => !paths.includes(path) && !origins.includes(path)))
      return { ...old, left: without(old.left), leftBehind: without(old.leftBehind) }
    })

  const { paths, clashing, allowed, picked } = picksOf(session, renames, form)
  const notes = new Map<string, string>()
  for (const change of session.changes) if (change.kind === 'renamed') notes.set(change.path, `Was ${change.from}`)
  for (const path of clashing) notes.set(path, 'Resolve its conflict first')
  const suggested = picked.length === 1 ? `Update ${nameOf(picked[0])}` : `Update ${countOf(picked.length)}`

  const { text: draft } = useDraftedDescription({ slug, session, paths: typed === null ? picked : [] })
  const message = typed ?? draft ?? ''
  const { broken, isWaiting, findsMore } = useBrokenDocuments({ slug, session, paths: picked, isSaving })

  // Asked again: people can have typed while the commit was on its way.
  const uncommittedNow = async () => {
    await openCommit(slug, session.id)
    return uncommittedPaths(await queryClient.fetchQuery({ ...sessionQuery(slug, session.id), staleTime: 0 })).length
  }
  const commit = useMutation({
    mutationFn: async (picked: string[]) => ((await findsMore()) ? null : commitSession(slug, session.id, message.trim() || suggested, picked)),
    onSuccess: async (committed, picked) => {
      if (!committed) return onHeld()
      const { commit } = committed
      onForm(emptyForm)
      onCommitted()
      if (commit) {
        const rest = await uncommittedNow().catch(() => null)
        const detail = rest === 0 ? `You're done: everything here is on ${branch}.` : rest === null ? `${countOf(picked.length)}.` : `${countOf(picked.length)}. ${countOf(rest)} still to commit.`
        toast({ tone: 'ok', title: `Committed to ${branch}`, detail })
      } else toast({ tone: 'ok', title: 'Nothing to commit', detail: `${branch} already has these changes.` })
    },
    // Also after a failure: what stopped it, like a new conflict, shows once this is read again.
    onSettled: (_, error) => {
      const read = Promise.all([queryClient.invalidateQueries(sessionQuery(slug, session.id)), queryClient.invalidateQueries(mainQuery(slug))])
      // What stopped the commit can keep this from being read too, so the failure shows without it.
      return error ? undefined : read
    },
  })
  const canCommit = picked.length > 0 && !commit.isPending
  const commitPicked = () => commit.mutate(picked)
  const conflicts = commit.error instanceof ApiError ? commit.error.body?.conflicts : undefined

  const formRef = useRef<HTMLDivElement>(null)
  const isEmpty = paths.length === 0
  useEffect(() => {
    if (!isEmpty) formRef.current?.querySelector('textarea')?.focus()
  }, [isEmpty])

  const heading = (
    <span {...stylex.props(styles.heading)}>
      Files to commit <span {...stylex.props(styles.count)}>{paths.length}</span>
    </span>
  )
  if (isEmpty) {
    return (
      <>
        <PaneHeader title="Files to commit" />
        <EmptyState icon={isSaving ? undefined : <Check size={20} />} title={isSaving ? 'Saving…' : `Everything is on ${branch}`}>{isSaving ? 'What you typed shows up here in a moment.' : 'What you change next shows up here.'}</EmptyState>
      </>
    )
  }
  return (
    <>
      <div role="group" aria-label="Files to commit" {...stylex.props(styles.files)}>
        <FileTree
          title="Changed files"
          startOpen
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
          bare
          files={paths}
          selected={selected ?? undefined}
          changes={changes}
          renames={renames}
          notes={notes}
          ticks={{ ticked: new Set(picked), disabled: clashing, onChange: tick }}
          details={(path, letter) => (
            <FileCounts slug={slug} session={session} path={path} isOpen={path === selected} change={changes.get(path)}>
              {letter}
            </FileCounts>
          )}
          onSelect={onSelect}
          hrefOf={hrefOf}
        />
      </div>
      {clashing.size > 0 && (
        <Banner tone="warn" action={allowed.length > 0 && <Button size="sm" onPress={onResolve}>{resolveLabel}</Button>}>
          {session.unsettled.length === 0
            ? `${clashing.size === 1 ? `${nameOf([...clashing][0])} was` : `${clashing.size} files were`} also changed on ${branch}.`
            : clashing.size === 1
              ? `${nameOf([...clashing][0])} has a conflict.`
              : `${clashing.size} files have conflicts.`}
        </Banner>
      )}
      <div ref={formRef} {...stylex.props(styles.form)}>
        {allowed.length > 0 && (
          <TextField
            label="What changed"
            multiline
            placeholder={suggested}
            value={message}
            onChange={(typed) => onForm((old) => ({ ...old, typed }))}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !matches(e, 'mod+enter')) return
              e.preventDefault()
              if (canCommit && !e.repeat) commitPicked()
            }}
          />
        )}
        {commit.error && (
          <ErrorText>
            {conflicts
              ? `Nothing was committed. Resolve conflicts first: ${conflicts.join(', ')}.`
              : `Couldn't commit: ${commit.error.message}`}
          </ErrorText>
        )}
        {broken.length > 0 && (
          <div role="alert">
            <Broken documents={broken} has={(path) => session.files.some((f) => f.path === path)} onOpenAt={onOpenAt} hrefAt={hrefAt} />
          </div>
        )}
        {isWaiting && <p {...stylex.props(styles.checking)}>Checking the files this affects…</p>}
        {allowed.length > 0 ? (
          <Button variant={broken.length > 0 ? 'secondary' : 'primary'} isDisabled={picked.length === 0} isPending={commit.isPending} onPress={commitPicked}>
            {broken.length > 0 ? 'Commit anyway' : `Commit ${countOf(picked.length)} to ${branch}`}
          </Button>
        ) : (
          <Button variant="primary" onPress={onResolve}>
            {resolveLabel}
          </Button>
        )}
      </div>
    </>
  )
}

/** One line, which opens to show each error once, with every file it stops. */
function Broken({ documents, has, onOpenAt, hrefAt }: { documents: BrokenDocument[]; has: (path: string) => boolean } & Pick<Props, 'onOpenAt' | 'hrefAt'>) {
  const [isOpen, setIsOpen] = useState(false)
  const errors = new Map<string, { error: BrokenDocument['error']; paths: string[] }>()
  for (const { path, error } of documents) {
    const key = JSON.stringify([error.path ?? path, error.line, error.message])
    const known = errors.get(key)
    if (known) known.paths.push(path)
    else errors.set(key, { error, paths: [path] })
  }
  return (
    <Disclosure isExpanded={isOpen} onExpandedChange={setIsOpen} className={cls(styles.broken)}>
      <Pressable slot="trigger" className={(s) => cls(styles.brokenTitle, s.isHovered && styles.hovered, s.isFocusVisible && shared.focusInset)}>
        <TriangleAlert size={15} {...stylex.props(styles.warn)} />
        <span {...stylex.props(shared.grow)}>
          {countOf(documents.length)} won’t compile
        </span>
        <ChevronRight size={14} {...stylex.props(styles.chevron, isOpen && styles.chevronOpen)} />
      </Pressable>
      <DisclosurePanel>
        <ul aria-label="Errors this causes" {...stylex.props(styles.errors)}>
          {[...errors].map(([key, { error, paths }]) => {
            // Not a file here, like one of a package from Typst Universe.
            const isElsewhere = !error.path || !has(error.path)
            const place = error.path && (error.line ? `${error.path}:${error.line}` : error.path)
            const others = paths.filter((path) => path !== error.path)
            const to = isElsewhere ? ([paths.find(has) ?? paths[0], null] as const) : ([error.path!, error.line] as const)
            return (
              <li key={key}>
                <Link
                  href={hrefAt(...to)}
                  onClickCapture={follow(() => onOpenAt(...to))}
                  className={(s) => cls(styles.cause, s.isHovered && styles.hovered, s.isFocusVisible && shared.focusInset)}
                >
                  <span>{error.message}</span>
                  {place && <span {...stylex.props(styles.place)}>{place}</span>}
                  {others.length > 0 && (
                    <span {...stylex.props(styles.stops)}>
                      {others.length < paths.length ? 'Also stops' : 'Stops'} {others.join(', ')}
                    </span>
                  )}
                </Link>
              </li>
            )
          })}
        </ul>
      </DisclosurePanel>
    </Disclosure>
  )
}

/** The counts of a file's lines and the letter of its change, which the counts are enough without when only lines changed. */
function FileCounts({ slug, session, path, isOpen, change, children }: { slug: string; session: SessionView; path: string; isOpen: boolean; change?: ChangeKind; children: ReactNode }) {
  const size = session.files.find((f) => f.path === path)?.size ?? 0
  const { counts, isLoading } = useFileChange(slug, session, path, { enabled: isOpen || size <= MAX_COUNTED_BYTES })
  const isCounted = isLoading || (counts && counts.added + counts.removed > 0)
  return (
    <>
      {counts && <LineCounts {...counts} />}
      {!(change === 'modified' && isCounted) && children}
    </>
  )
}
