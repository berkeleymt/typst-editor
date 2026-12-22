import { useMutation, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Plus } from 'lucide-react'
import { type FormEvent, useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { createWorkspace, workspacesQuery } from '@/lib/api'

export const Route = createFileRoute('/_app/')({
  loader: ({ context }) => context.queryClient.ensureQueryData(workspacesQuery),
  component: Home,
})

function Home() {
  const { data } = useSuspenseQuery(workspacesQuery)

  return (
    <main className="mx-auto w-full max-w-3xl flex-1 p-6">
      <div className="flex items-center justify-between">
        <h1 className="text-lg font-semibold">Workspaces</h1>
        {data.can_create && <NewWorkspace />}
      </div>
      {data.workspaces.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          {data.can_create
            ? 'No workspaces yet. Add one for a git repository of Typst files.'
            : "You don't have access to any workspaces yet. Ask an admin to add you."}
        </p>
      ) : (
        <ul className="mt-4 divide-y rounded-lg border">
          {data.workspaces.map((w) => (
            <li key={w.slug}>
              <Link
                to="/w/$workspace"
                params={{ workspace: w.slug }}
                className="flex items-baseline justify-between gap-4 px-4 py-3 hover:bg-accent"
              >
                <span className="font-medium">{w.name}</span>
                <span className="truncate font-mono text-xs text-muted-foreground">{w.repo}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </main>
  )
}

function NewWorkspace() {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [repo, setRepo] = useState('')
  const [name, setName] = useState('')

  // The address defaults to the repository's name.
  const slug = (repo.split('/')[1] ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')

  const create = useMutation({
    mutationFn: () => createWorkspace({ slug, name: name.trim() || repo.split('/')[1] || repo, repo }),
    onSuccess: async () => {
      await queryClient.invalidateQueries(workspacesQuery)
      setOpen(false)
      setRepo('')
      setName('')
    },
  })

  function submit(e: FormEvent) {
    e.preventDefault()
    create.mutate()
  }

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button size="sm">
          <Plus />
          New workspace
        </Button>
      </DialogTrigger>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New workspace</DialogTitle>
            <DialogDescription>A workspace is one git repository. Its files stay in git.</DialogDescription>
          </DialogHeader>
          <label className="grid gap-1.5 text-sm">
            Repository
            <Input
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="berkeleymt/handbook"
              autoFocus
              required
            />
          </label>
          <label className="grid gap-1.5 text-sm">
            Name
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder={repo.split('/')[1] ?? 'Handbook'} />
          </label>
          {create.error && (
            <p role="alert" className="text-sm text-destructive">
              {create.error.message}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" disabled={create.isPending || !slug}>
              Add workspace
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
