import { useNavigate } from '@tanstack/react-router'

import { ApiError } from '@/lib/api'
import { Button } from '@/ui/button'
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
          <Button onPress={() => void navigate({ to: '/' })}>Back to workspaces</Button>
          <KeptTextsButton slug={slug} />
        </>
      }
    >
      Someone took you off this workspace, or it was deleted.
    </EmptyState>
  )
}
