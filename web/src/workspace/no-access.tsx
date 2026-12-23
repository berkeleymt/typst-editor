import { useNavigate } from '@tanstack/react-router'

import { ApiError } from '@/lib/api'
import { LinkButton } from '@/ui/button'
import { EmptyState } from '@/ui/feedback'
import { Lock } from '@/ui/icons'
import { KeptTextsButton } from '@/workspace/kept-texts'

export const isRefusal = (error: unknown) => error instanceof ApiError && (error.status === 403 || error.status === 404)

export function NoAccess({ slug }: { slug: string }) {
  const navigate = useNavigate()
  return (
    <EmptyState
      icon={<Lock size={20} />}
      title="You no longer have access"
      action={
        <>
          <LinkButton href="/" onFollow={() => void navigate({ to: '/' })}>
            Back to workspaces
          </LinkButton>
          <KeptTextsButton slug={slug} />
        </>
      }
    >
      Someone took you off this workspace, or it was deleted.
    </EmptyState>
  )
}
