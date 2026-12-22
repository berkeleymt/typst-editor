import { useMutation, useQuery } from '@tanstack/react-query'
import { diffLines } from 'diff'
import { useMemo, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { fileAtQuery, historyQuery, writeFile } from '@/lib/api'
import { cn, timeAgo } from '@/lib/utils'

const endWithNewline = (text: string) => (text === '' || text.endsWith('\n') ? text : `${text}\n`)

type Props = {
  slug: string
  session: string
  branch: string
  path: string
  canEdit: boolean
  onClose: () => void
}

/** A file's committed versions: what each commit changed, and a way back to any of them. */
export function HistoryDialog({ slug, session, branch, path, canEdit, onClose }: Props) {
  const { data: entries, error } = useQuery(historyQuery(slug, path))
  const [picked, setPicked] = useState<string>()
  const index = Math.max(0, entries?.findIndex((e) => e.commit === picked) ?? 0)
  const entry = entries?.[index]
  // The version before this one is the next commit down that touched the file.
  const previous = entries?.[index + 1]

  const after = useQuery({ ...fileAtQuery(slug, entry?.commit ?? '', path), enabled: !!entry })
  const before = useQuery({ ...fileAtQuery(slug, previous?.commit ?? '', path), enabled: !!previous })
  const loaded = after.isSuccess && (!previous || before.isSuccess)
  const parts = useMemo(
    // A missing final newline isn't a change worth showing.
    () => (loaded ? diffLines(endWithNewline(before.data ?? ''), endWithNewline(after.data ?? '')) : []),
    [loaded, before.data, after.data],
  )

  const restore = useMutation({
    mutationFn: () => writeFile(slug, session, path, after.data ?? ''),
    onSuccess: onClose,
  })

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-5xl">
        <DialogHeader>
          <DialogTitle>History of {path}</DialogTitle>
          <DialogDescription>Commits on {branch} that changed this file, newest first.</DialogDescription>
        </DialogHeader>
        {error && <p className="text-sm text-destructive">Couldn't load the history: {error.message}</p>}
        {entries?.length === 0 && (
          <p className="text-sm text-muted-foreground">This file hasn't been committed to {branch} yet.</p>
        )}
        {entry && (
          <div className="grid h-[60vh] min-h-0 grid-cols-[16rem_1fr] gap-3">
            <ul className="overflow-auto rounded-md border">
              {entries!.map((e, i) => (
                <li key={e.commit}>
                  <button
                    type="button"
                    onClick={() => setPicked(e.commit)}
                    className={cn('block w-full border-b px-3 py-2 text-left hover:bg-accent', i === index && 'bg-accent')}
                  >
                    <span className="block truncate text-sm font-medium">{e.summary}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {e.author} · {timeAgo(new Date(e.time * 1000).toISOString())}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex min-h-0 min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate text-xs text-muted-foreground">
                  <span className="font-mono">{entry.commit.slice(0, 7)}</span>
                  {previous ? ' compared with the version before it' : ', where the file was added'}
                </span>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!loaded || after.data == null || restore.isPending}
                    onClick={() => restore.mutate()}
                    title="Puts this version's text into the session. Nothing reaches the branch until you commit."
                  >
                    Restore this version
                  </Button>
                )}
              </div>
              {restore.error && <p className="text-sm text-destructive">Couldn't restore: {restore.error.message}</p>}
              <pre className="min-h-0 flex-1 overflow-auto rounded-md border font-mono text-xs">
                {!loaded
                  ? null
                  : after.data == null
                    ? <span className="block p-3 text-muted-foreground">Not a text file at this commit.</span>
                    : parts.map((part, i) => (
                        <span
                          key={i}
                          className={cn(
                            'block px-3 whitespace-pre-wrap',
                            part.added && 'bg-green-500/15',
                            part.removed && 'bg-red-500/15 line-through decoration-red-500/40',
                          )}
                        >
                          {part.value.replace(/\n$/, '')}
                        </span>
                      ))}
              </pre>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
