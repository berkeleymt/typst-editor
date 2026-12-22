import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { ApiError, commitSession, mainQuery, type SessionView, sessionQuery } from '../lib/api'
import { useDraftedDescription } from '../lib/use-drafted-description'
import { Button } from '../ui/button'
import { Checkbox } from '../ui/choice'
import { Dialog } from '../ui/dialog'
import { TextField } from '../ui/field'
import { shared } from '../ui/styles'
import { toast } from '../ui/toast'
import { color, radius, text } from '../ui/tokens.stylex'

const styles = stylex.create({
  form: { display: 'flex', flexDirection: 'column', gap: 16 },
  files: { borderRadius: radius.panel, borderWidth: 1, borderColor: color.line, maxHeight: 280, overflow: 'auto' },
  file: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    height: 38,
    paddingInline: 12,
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderColor: color.line,
  },
  folder: { color: color.ink3 },
  kind: { color: color.ink3, fontSize: text.small },
  error: { color: color.bad },
})

const nameOf = (path: string) => path.split('/').at(-1)!
const countOf = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`
const kinds = { added: 'added', modified: 'changed', deleted: 'deleted', renamed: 'renamed' }

type Props = { slug: string; session: SessionView; branch: string; onClose: () => void }

/** Puts the files you tick on the default branch, as one commit. */
export function CommitDialog({ slug, session, branch, onClose }: Props) {
  const queryClient = useQueryClient()
  // Null until something is typed; a draft never replaces what was.
  const [typed, setTyped] = useState<string | null>(null)
  // What was unticked, so that a file that changes while this is open is ticked.
  const [left, setLeft] = useState<Set<string>>(new Set())

  const clashing = new Set(session.conflicts.map((c) => c.path))
  const rows = [
    ...session.changes.map(({ path, kind, from }) => ({ path, about: from ? `renamed from ${nameOf(from)}` : kinds[kind] })),
    // Settled by taking the branch's version: nothing changes, but the commit records it.
    ...session.settled
      .filter((path) => !session.changes.some((c) => c.path === path))
      .map((path) => ({ path, about: `same as ${branch}, conflict settled` })),
  ]
  const allowed = rows.map((r) => r.path).filter((path) => !clashing.has(path))
  const picked = allowed.filter((path) => !left.has(path))
  const suggested = picked.length === 1 ? `Update ${nameOf(picked[0])}` : `Update ${countOf(picked.length)}`

  const version = [session.base_commit, ...session.files.filter((f) => picked.includes(f.path)).map((f) => f.blob)].join()
  const { text: draft } = useDraftedDescription({ slug, session: session.id, paths: typed === null ? picked : [], version })
  const message = typed ?? draft ?? ''

  const commit = useMutation({
    mutationFn: () => commitSession(slug, session.id, message.trim() || suggested, picked),
    onSuccess: ({ commit }) => {
      onClose()
      if (commit) toast({ tone: 'ok', title: `Committed to ${branch}`, detail: countOf(picked.length) })
      else toast({ tone: 'ok', title: 'Nothing to commit', detail: `${branch} already has these changes.` })
    },
    // Also after a failure: what stopped it, like a new conflict, shows once this is read again.
    onSettled: () =>
      Promise.all([queryClient.invalidateQueries(sessionQuery(slug, session.id)), queryClient.invalidateQueries(mainQuery(slug))]),
  })
  const conflicts = commit.error instanceof ApiError ? commit.error.body?.conflicts : undefined

  return (
    <Dialog
      isOpen
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={`Commit to ${branch}`}
      description="The files you tick go to everyone, with everyone's changes in them. The rest stay here, uncommitted."
      footer={
        <>
          <Button onPress={onClose}>Cancel</Button>
          <Button variant="primary" isDisabled={picked.length === 0} isPending={commit.isPending} onPress={() => commit.mutate()}>
            Commit {countOf(picked.length)}
          </Button>
        </>
      }
    >
      <div {...stylex.props(styles.form)}>
        <TextField
          label="What changed"
          hint={typed === null && draft ? 'Drafted for you. Edit it as you like.' : undefined}
          multiline
          autoFocus
          placeholder={suggested}
          value={message}
          onChange={setTyped}
        />
        <div role="group" aria-label="Files to commit" {...stylex.props(styles.files)}>
          <div {...stylex.props(styles.file)}>
            <Checkbox
              isSelected={picked.length > 0 && picked.length === allowed.length}
              isIndeterminate={picked.length > 0 && picked.length < allowed.length}
              isDisabled={allowed.length === 0}
              onChange={(all) => setLeft(new Set(all ? [] : allowed))}
            >
              {picked.length} of {countOf(rows.length)}
            </Checkbox>
          </div>
          {rows.map(({ path, about }) => (
            <div key={path} {...stylex.props(styles.file)}>
              <Checkbox
                isSelected={picked.includes(path)}
                isDisabled={clashing.has(path)}
                onChange={(isOn) =>
                  setLeft((old) => {
                    const next = new Set(old)
                    if (isOn) next.delete(path)
                    else next.add(path)
                    return next
                  })
                }
              >
                <span>
                  <span {...stylex.props(styles.folder)}>{path.slice(0, -nameOf(path).length)}</span>
                  {nameOf(path)}
                </span>
              </Checkbox>
              <span {...stylex.props(styles.kind, shared.truncate)}>{clashing.has(path) ? 'settle its conflict first' : about}</span>
            </div>
          ))}
        </div>
        {commit.error && (
          <p role="alert" {...stylex.props(styles.error)}>
            {conflicts
              ? `Nothing was committed. Also changed on ${branch}, in ways that don't combine: ${conflicts.join(', ')}.`
              : `Couldn't commit: ${commit.error.message}`}
          </p>
        )}
      </div>
    </Dialog>
  )
}
