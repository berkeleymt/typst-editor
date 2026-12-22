import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { type Conflict, resolveConflict, sessionQuery } from '@/lib/api'
import { cn } from '@/lib/utils'

type Props = {
  slug: string
  session: string
  branch: string
  conflicts: Conflict[]
  onClose: () => void
}

/** Settles files changed both here and on the default branch, one at a time. */
export function ResolveDialog({ slug, session, branch, conflicts, onClose }: Props) {
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState(conflicts[0]?.path)
  const conflict = conflicts.find((c) => c.path === selected) ?? conflicts[0]

  const resolve = useMutation({
    mutationFn: (keep: 'mine' | 'theirs') => resolveConflict(slug, session, conflict.path, keep),
    onSuccess: () => queryClient.invalidateQueries(sessionQuery(slug, session)),
  })

  if (!conflict) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>All settled</DialogTitle>
            <DialogDescription>Nothing conflicts with {branch} any more. You can commit.</DialogDescription>
          </DialogHeader>
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>Changed in both places</DialogTitle>
          <DialogDescription>
            {conflicts.length === 1 ? 'This file was' : 'These files were'} changed in this session and on {branch}, in
            ways that don't combine. Pick which version to keep. To combine them by hand, keep this session's and
            edit it.
          </DialogDescription>
        </DialogHeader>
        {conflicts.length > 1 && (
          <div className="flex flex-wrap gap-1">
            {conflicts.map((c) => (
              <button
                key={c.path}
                type="button"
                onClick={() => setSelected(c.path)}
                className={cn(
                  'rounded-md border px-2 py-1 font-mono text-xs',
                  c.path === conflict.path ? 'bg-accent font-medium' : 'text-muted-foreground hover:bg-accent',
                )}
              >
                {c.path}
              </button>
            ))}
          </div>
        )}
        <div className="grid min-h-0 grid-cols-2 gap-3">
          <Side
            title="This session"
            text={conflict.mine}
            action="Keep this session's"
            disabled={resolve.isPending}
            onPick={() => resolve.mutate('mine')}
          />
          <Side
            title={`On ${branch}`}
            text={conflict.theirs}
            action={`Take ${branch}'s`}
            disabled={resolve.isPending}
            onPick={() => resolve.mutate('theirs')}
          />
        </div>
        {resolve.error && (
          <p role="alert" className="text-sm text-destructive">
            Couldn't settle {conflict.path}: {resolve.error.message}
          </p>
        )}
      </DialogContent>
    </Dialog>
  )
}

type SideProps = { title: string; text: string | null; action: string; disabled: boolean; onPick: () => void }

function Side({ title, text, action, disabled, onPick }: SideProps) {
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{title}</h3>
        <Button size="sm" variant="outline" disabled={disabled} onClick={onPick}>
          {action}
        </Button>
      </div>
      {text === null ? (
        <p className="rounded-md border p-3 text-sm text-muted-foreground">Deleted here, or not a text file.</p>
      ) : (
        <pre className="max-h-[50vh] overflow-auto rounded-md border p-3 font-mono text-xs whitespace-pre-wrap">{text}</pre>
      )}
    </div>
  )
}
