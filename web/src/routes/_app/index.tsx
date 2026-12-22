import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { type FormEvent, useState } from 'react'

import { AccountMenu } from '@/components/account-menu'
import { createWorkspace, workspacesQuery } from '@/lib/api'

import { Button } from '../../ui/button'
import { Dialog } from '../../ui/dialog'
import { EmptyState } from '../../ui/feedback'
import { TextField } from '../../ui/field'
import { Frame, Where } from '../../ui/frame'
import { BookText, Plus } from '../../ui/icons'
import { List } from '../../ui/list'
import { color, text } from '../../ui/tokens.stylex'

const styles = stylex.create({
  scroll: { flexGrow: 1, minWidth: 0, overflow: 'auto' },
  column: { maxWidth: 780, marginInline: 'auto', paddingBlock: 48, paddingInline: 24 },
  head: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, marginBottom: 20 },
  title: { fontSize: text.display, lineHeight: '28px', fontWeight: 600, letterSpacing: '-0.02em' },
  form: { display: 'flex', flexDirection: 'column', gap: 14 },
  error: { color: color.bad },
})

export const Route = createFileRoute('/_app/')({
  loader: ({ context }) => context.queryClient.ensureQueryData(workspacesQuery),
  component: Home,
})

function Home() {
  const { data } = useSuspenseQuery(workspacesQuery)
  const navigate = useNavigate()
  const [adding, setAdding] = useState(false)

  return (
    <Frame
      bar={
        <>
          <Where here="BMT Typst" />
          <AccountMenu />
        </>
      }
    >
      <div {...stylex.props(styles.scroll)}>
        <div {...stylex.props(styles.column)}>
          <div {...stylex.props(styles.head)}>
            <h1 {...stylex.props(styles.title)}>Workspaces</h1>
            {data.can_create && (
              <Button onPress={() => setAdding(true)}>
                <Plus size={14} />
                New workspace
              </Button>
            )}
          </div>
          {data.workspaces.length === 0 ? (
            <EmptyState icon={<BookText size={20} />} title="No workspaces yet">
              {data.can_create ? 'Add one for a git repository of Typst files.' : 'Ask an admin to give you access to one.'}
            </EmptyState>
          ) : (
            <List
              label="Workspaces"
              rows={data.workspaces.map((w) => ({ id: w.slug, icon: <BookText size={16} />, title: w.name, detail: w.repo }))}
              onOpen={(slug) => void navigate({ to: '/w/$workspace', params: { workspace: slug } })}
            />
          )}
        </div>
      </div>
      <Dialog
        isOpen={adding}
        onOpenChange={setAdding}
        title="New workspace"
        description="A workspace is one git repository. Its files stay in git."
      >
        <NewWorkspace onClose={() => setAdding(false)} />
      </Dialog>
    </Frame>
  )
}

function NewWorkspace({ onClose }: { onClose: () => void }) {
  const queryClient = useQueryClient()
  const [repo, setRepo] = useState('')
  const [name, setName] = useState('')

  // The address and the name default to the repository's.
  const repoName = repo.trim().split('/')[1] ?? ''
  const slug = repoName.toLowerCase().replace(/[^a-z0-9-]+/g, '-')

  const create = useMutation({
    mutationFn: () => createWorkspace({ slug, name: name.trim() || repoName, repo: repo.trim() }),
    onSuccess: async () => {
      await queryClient.invalidateQueries(workspacesQuery)
      onClose()
    },
  })

  function submit(e: FormEvent) {
    e.preventDefault()
    if (slug) create.mutate()
  }

  return (
    <form onSubmit={submit} {...stylex.props(styles.form)}>
      <TextField label="Repository" code placeholder="berkeleymt/handbook" autoFocus value={repo} onChange={setRepo} />
      <TextField label="Name" placeholder={repoName || 'Handbook'} value={name} onChange={setName} />
      {create.error && (
        <p role="alert" {...stylex.props(styles.error)}>
          {create.error.message}
        </p>
      )}
      <Button type="submit" variant="primary" isDisabled={!slug} isPending={create.isPending}>
        Add workspace
      </Button>
    </form>
  )
}
