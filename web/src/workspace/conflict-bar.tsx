import { useMutation, useQueryClient } from '@tanstack/react-query'

import { settleConflict } from '@/lib/api'
import type { Unsettled } from '@/lib/generated/Unsettled'
import { nameOf } from '@/lib/paths'
import { Button } from '@/ui/button'
import { Banner } from '@/ui/feedback'
import { toast } from '@/ui/toast'

type Props = { slug: string; session: string; conflict: Unsettled; isSideBySide: boolean; onSideBySide: (isSideBySide: boolean) => void }

const KEEP = { file: "Keep this session's", folder: 'Keep the folder', deleted: 'Keep it deleted' }
const HAS = { file: 'has one version', folder: 'has a folder there', deleted: 'deleted it' }

function useSettle(slug: string, session: string, path: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (keep: 'current' | 'theirs') => settleConflict(slug, session, path, keep),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session', slug] }),
    onError: (error) => {
      toast({ tone: 'bad', title: "Couldn't settle this conflict", detail: error.message })
    },
  })
}

/** What is left to do about the conflict in a file, with what settles it other than editing its text. */
export function ConflictBar({ slug, session, conflict, isSideBySide, onSideBySide }: Props) {
  const settle = useSettle(slug, session, conflict.path)
  const button = (label: string, keep: 'current' | 'theirs') => (
    <Button size="sm" isDisabled={settle.isPending} onPress={() => settle.mutate(keep)}>
      {label}
    </Button>
  )
  const name = nameOf(conflict.path)
  if (conflict.kind === 'markers')
    return (
      <Banner
        tone="warn"
        action={
          <>
            <Button size="sm" onPress={() => onSideBySide(!isSideBySide)}>
              {isSideBySide ? 'Back to text' : 'Side by side'}
            </Button>
            {button('Mark as resolved', 'current')}
          </>
        }
      >
        {name} has a conflict{conflict.theirs_path && `, and ${conflict.name} calls it ${conflict.theirs_path}`}. {isSideBySide ? 'Choose a version of each part.' : 'Choose a version in the text, or edit it and take the markers out.'}
      </Banner>
    )
  if (conflict.kind === 'name')
    return (
      <Banner
        tone="warn"
        action={
          <>
            {button(`Keep ${name}`, 'current')}
            {button(`Use ${nameOf(conflict.theirs_path ?? '')}`, 'theirs')}
          </>
        }
      >
        {name} has a conflict: {conflict.name} calls it {conflict.theirs_path}.
      </Banner>
    )
  const other = conflict.is_main ? conflict.name : `“${conflict.name}”`
  return (
    <Banner
      tone="warn"
      action={
        <>
          {button(KEEP[conflict.mine], 'current')}
          {button(conflict.theirs_deleted ? 'Delete it' : conflict.is_main ? `Use ${conflict.name}'s` : 'Use the other', 'theirs')}
        </>
      }
    >
      {name} has a conflict: this session {HAS[conflict.mine]}, and {other} {conflict.theirs_deleted ? 'has no such file' : 'has another'}.
    </Banner>
  )
}

/** A file here where main has a folder: only one of them can have the name. */
export function FolderBar({ slug, session, branch, path }: { slug: string; session: string; branch: string; path: string }) {
  const settle = useSettle(slug, session, path)
  return (
    <Banner
      tone="warn"
      action={
        <Button size="sm" isPending={settle.isPending} onPress={() => settle.mutate('theirs')}>
          Use {branch}'s folder
        </Button>
      }
    >
      {branch} has a folder named {nameOf(path)}. Rename the file here to keep both.
    </Banner>
  )
}
