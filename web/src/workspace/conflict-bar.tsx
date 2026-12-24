import { useMutation, useQueryClient } from '@tanstack/react-query'

import { settleConflict } from '@/lib/api'
import type { Unsettled } from '@/lib/generated/Unsettled'
import { nameOf } from '@/lib/paths'
import { Button } from '@/ui/button'
import { Banner } from '@/ui/feedback'
import { toast } from '@/ui/toast'

type Props = { slug: string; session: string; conflict: Unsettled }

/** What is left to do about the conflict in a file, with what settles it other than editing its text. */
export function ConflictBar({ slug, session, conflict }: Props) {
  const queryClient = useQueryClient()
  const settle = useMutation({
    mutationFn: (keep: 'current' | 'theirs') => settleConflict(slug, session, conflict.path, keep),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['session', slug] }),
    onError: (error) => {
      toast({ tone: 'bad', title: "Couldn't settle this conflict", detail: error.message })
    },
  })
  const button = (label: string, keep: 'current' | 'theirs') => (
    <Button size="sm" isDisabled={settle.isPending} onPress={() => settle.mutate(keep)}>
      {label}
    </Button>
  )
  const name = nameOf(conflict.path)
  if (conflict.kind === 'markers')
    return (
      <Banner tone="warn" action={button('Mark as resolved', 'current')}>
        {name} has a conflict{conflict.theirs_path && `, and ${conflict.name} calls it ${conflict.theirs_path}`}. Choose a version in the text, or edit it and take the markers out.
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
          {button(conflict.mine_deleted ? 'Keep it deleted' : "Keep this session's", 'current')}
          {button(conflict.theirs_deleted ? 'Delete it' : conflict.is_main ? `Use ${conflict.name}'s` : 'Use the other', 'theirs')}
        </>
      }
    >
      {name} has a conflict: this session {conflict.mine_deleted ? 'deleted it' : 'has one version'}, and {other} {conflict.theirs_deleted ? 'has no such file' : 'has another'}.
    </Banner>
  )
}
