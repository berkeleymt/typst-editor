import { useIsFetching } from '@tanstack/react-query'
import { useState } from 'react'

import { sessionQuery } from '@/lib/api'
import { GitBranch, GitCommitHorizontal } from '@/ui/icons'
import { StatusButton } from '@/ui/status-bar'

type Props = {
  slug: string
  branch: string
  /** The session being edited, if there is one. */
  session: string | null
  hasChanges: boolean
  /** Whether everything typed here has reached the server. */
  isSaved: boolean
}

/** The branch, with a star while there are edits that aren't committed. */
export function BranchButton({ slug, branch, session, hasChanges, isSaved }: Props) {
  const isReading = useIsFetching(sessionQuery(slug, session ?? '')) > 0
  // What was just saved isn't among the changes until they are read again, so the star waits for that.
  const [isStarred, setIsStarred] = useState(hasChanges)
  if (isStarred !== hasChanges && (hasChanges || !isReading)) setIsStarred(hasChanges)
  return (
    <StatusButton label={isStarred ? `${branch}* with uncommitted changes, history` : `${branch}, history`} tooltip="History">
      <GitBranch size={13} />
      <span aria-busy={!isSaved}>
        {branch}
        {isStarred && '*'}
      </span>
    </StatusButton>
  )
}

/** The commit the whole workspace is shown at. */
export function CommitButton({ commit, summary }: { commit: string; summary?: string }) {
  const id = commit.slice(0, 7)
  return (
    <StatusButton isNotice label={`${id}${summary ? ` ${summary}` : ''}, history`} tooltip={summary ?? 'History'}>
      <GitCommitHorizontal size={13} />
      {id}
    </StatusButton>
  )
}
