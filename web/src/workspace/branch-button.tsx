import { Button } from '@/ui/button'
import { GitBranch, GitCommitHorizontal } from '@/ui/icons'
import { Tooltip } from '@/ui/tooltip'

/** `isSaved` is whether everything typed here has reached the server. */
export const BranchButton = ({ branch, isSaved }: { branch: string; isSaved: boolean }) => (
  <Tooltip label="History">
    <Button size="sm" aria-label={`${branch}, history`}>
      <GitBranch size={14} />
      <span aria-busy={!isSaved}>{branch}</span>
    </Button>
  </Tooltip>
)

/** The commit the whole workspace is shown at. */
export function CommitButton({ commit, summary }: { commit: string; summary?: string }) {
  const id = commit.slice(0, 7)
  return (
    <Tooltip label={summary ?? 'History'}>
      <Button size="sm" aria-label={`${id}${summary ? ` ${summary}` : ''}, history`}>
        <GitCommitHorizontal size={14} />
        {id}
      </Button>
    </Tooltip>
  )
}
