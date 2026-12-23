import { useNavigate } from '@tanstack/react-router'

import { ApiError } from '@/lib/api'
import { LinkButton } from '@/ui/button'
import { EmptyState } from '@/ui/feedback'
import { Lock } from '@/ui/icons'
import { LeftoverTexts, useLeftovers } from '@/workspace/leftover-texts'

export const isRefusal = (error: unknown) => error instanceof ApiError && (error.status === 403 || error.status === 404)

export function NoAccess({ slug }: { slug: string }) {
  const navigate = useNavigate()
  const leftovers = useLeftovers(slug)
  return (
    <>
      <LeftoverTexts leftovers={leftovers} />
      <EmptyState
        icon={<Lock size={20} />}
        title="You no longer have access"
        action={
          <LinkButton href="/" onFollow={() => void navigate({ to: '/' })}>
            Back to workspaces
          </LinkButton>
        }
      >
        Someone took you off this workspace, or it was deleted.
      </EmptyState>
    </>
  )
}
