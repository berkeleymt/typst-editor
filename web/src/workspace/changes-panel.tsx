import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type Dispatch, type SetStateAction, useEffect, useRef } from 'react'
import { Button as AriaButton } from 'react-aria-components'

import { ApiError, commitSession, mainQuery, type SessionView, sessionQuery } from '@/lib/api'
import { useDraftedDescription } from '@/lib/use-drafted-description'
import { Button } from '@/ui/button'
import { Checkbox } from '@/ui/choice'
import { EmptyState } from '@/ui/feedback'
import { TextField } from '@/ui/field'
import { cls, shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, text } from '@/ui/tokens.stylex'
import { LineCounts } from './line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  all: { display: 'flex', alignItems: 'center', height: 32, flexShrink: 0, paddingInline: 12, color: color.ink2 },
  files: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  list: { flexGrow: 1, minHeight: 0, overflow: 'auto' },
  file: { display: 'flex', alignItems: 'center', paddingInlineStart: 12 },
  open: { display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, minHeight: 32, paddingBlock: 4, paddingInlineStart: 8, paddingInlineEnd: 12, textAlign: 'left', cursor: 'default' },
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed },
  label: { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 },
  deleted: { textDecorationLine: 'line-through', color: color.ink3 },
  about: { color: color.ink3, fontSize: text.small },
  form: { display: 'flex', flexDirection: 'column', gap: 10, flexShrink: 0, padding: 12, borderTopWidth: 1, borderColor: color.line },
  error: { color: color.bad },
})

const nameOf = (path: string) => path.split('/').at(-1)!
const folderOf = (path: string) => path.split('/').slice(0, -1).join('/')
const countOf = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
const movedFrom = (from: string, to: string) => (nameOf(from) === nameOf(to) ? `moved from ${folderOf(from) || 'the top'}` : `renamed from ${nameOf(from)}`)
const kinds = { added: 'new', modified: '', deleted: 'deleted', renamed: 'renamed' }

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
  slug: string
  session: SessionView
  branch: string
  /** Something typed isn't in `session` yet. */
  isSaving: boolean
  form: CommitForm
  onForm: Dispatch<SetStateAction<CommitForm>>
  isMessageFocused: boolean
  /** The file whose changes are open. */
  selected: string | null
  onSelect: (path: string) => void
  onCommitted: () => void
}

/** Everything that isn't on the default branch yet, in the sidebar; the files you tick go there as one commit. */
export function ChangesPanel({ slug, session, branch, isSaving, form, onForm, isMessageFocused, selected, onSelect, onCommitted }: Props) {
  const queryClient = useQueryClient()
  const { typed, left } = form
  const setLeft = (left: Set<string>) => onForm((old) => ({ ...old, left }))

  const clashing = new Set(session.conflicts.map((c) => c.path))
  const rows = uncommittedPaths(session).map((path) => {
    const change = session.changes.find((c) => c.path === path)
    // Settled by taking the branch's version: nothing changes, but the commit records it.
    if (!change) return { path, about: `same as ${branch}, conflict settled` }
    return { path, about: change.from ? movedFrom(change.from, path) : kinds[change.kind] }
  })
  const allowed = rows.map((r) => r.path).filter((path) => !clashing.has(path))
  const picked = allowed.filter((path) => !left.has(path))
  const suggested = picked.length === 1 ? `Update ${nameOf(picked[0])}` : `Update ${countOf(picked.length)}`

  const version = [session.base_commit, ...session.files.filter((f) => picked.includes(f.path)).map((f) => f.blob)].join()
  const { text: draft } = useDraftedDescription({ slug, session: session.id, paths: typed === null ? picked : [], version })
  const message = typed ?? draft ?? ''

  const commit = useMutation({
    mutationFn: () => commitSession(slug, session.id, message.trim() || suggested, picked),
    onSuccess: ({ commit }) => {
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
  const isEmpty = rows.length === 0
  useEffect(() => {
    if (isMessageFocused && !isEmpty) formRef.current?.querySelector('textarea')?.focus()
  }, [isMessageFocused, isEmpty])

  if (isEmpty) {
    return (
      <section aria-label="Changes" {...stylex.props(styles.root)}>
        <EmptyState title={isSaving ? 'Saving…' : 'No changes'}>{isSaving ? 'What you typed shows up here in a moment.' : `Everything here is on ${branch}.`}</EmptyState>
      </section>
    )
  }
  return (
    <section aria-label="Changes" {...stylex.props(styles.root)}>
      <div role="group" aria-label="Files to commit" {...stylex.props(styles.files)}>
        <div {...stylex.props(styles.all)}>
          <Checkbox
            isSelected={picked.length > 0 && picked.length === allowed.length}
            isIndeterminate={picked.length > 0 && picked.length < allowed.length}
            isDisabled={allowed.length === 0}
            onChange={(all) => setLeft(new Set(all ? [] : allowed))}
          >
            {picked.length} of {countOf(rows.length)}
          </Checkbox>
        </div>
        <div {...stylex.props(styles.list)}>
          {rows.map(({ path, about }) => (
            <ChangedRow
              key={path}
              slug={slug}
              session={session}
              path={path}
              about={clashing.has(path) ? 'settle its conflict first' : about}
              isTicked={picked.includes(path)}
              isDisabled={clashing.has(path)}
              onTick={(isOn) => {
                const next = new Set(left)
                if (isOn) next.delete(path)
                else next.add(path)
                setLeft(next)
              }}
              isOpen={path === selected}
              onOpen={() => onSelect(path)}
            />
          ))}
        </div>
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
        <Button variant="primary" isDisabled={picked.length === 0} isPending={commit.isPending} onPress={() => commit.mutate()}>
          Commit {countOf(picked.length)} to {branch}
        </Button>
      </div>
    </section>
  )
}

type RowProps = {
  slug: string
  session: SessionView
  path: string
  about: string
  isTicked: boolean
  isDisabled: boolean
  onTick: (isTicked: boolean) => void
  isOpen: boolean
  onOpen: () => void
}

function ChangedRow({ slug, session, path, about, isTicked, isDisabled, onTick, isOpen, onOpen }: RowProps) {
  const size = session.files.find((f) => f.path === path)?.size ?? 0
  const { change, counts } = useFileChange(slug, session, path, { enabled: isOpen || size <= MAX_COUNTED_BYTES })
  const details = [folderOf(path), about].filter(Boolean).join(' · ')
  return (
    <div {...stylex.props(styles.file, isOpen && styles.selected)}>
      <Checkbox aria-label={path} isSelected={isTicked} isDisabled={isDisabled} onChange={onTick} />
      <AriaButton
        aria-current={isOpen || undefined}
        onPress={onOpen}
        className={(s) => cls(styles.open, s.isHovered && !isOpen && styles.hovered, s.isFocusVisible && shared.focusInset)}
      >
        <span {...stylex.props(styles.label)}>
          <span {...stylex.props(shared.truncate, change?.kind === 'deleted' && styles.deleted)}>{nameOf(path)}</span>
          {details && <span {...stylex.props(styles.about, shared.truncate)}>{details}</span>}
        </span>
        {counts && <LineCounts {...counts} />}
      </AriaButton>
    </div>
  )
}
