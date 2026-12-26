import * as stylex from '@stylexjs/stylex'

import { Button } from '@/ui/button'
import { GitBranch, GitCommitHorizontal } from '@/ui/icons'
import { color } from '@/ui/tokens.stylex'
import { Tooltip } from '@/ui/tooltip'

const styles = stylex.create({ count: { fontWeight: 400, color: color.ink2 } })

const changesOf = (count: number) => (count > 0 ? `${count} uncommitted ${count === 1 ? 'change' : 'changes'}` : '')
const labelOf = (...parts: (string | undefined)[]) => `${parts.filter(Boolean).join(' ')}, history`

/** `isSaved` is whether everything typed here has reached the server, and `count` how many files aren't committed. */
export const BranchButton = ({ branch, isSaved, count }: { branch: string; isSaved: boolean; count: number }) => (
  <Tooltip label="History">
    <Button size="sm" aria-label={labelOf(branch, changesOf(count))}>
      <GitBranch size={14} />
      <span aria-busy={!isSaved}>{branch}</span>
      {count > 0 && <span {...stylex.props(styles.count)}>{changesOf(count)}</span>}
    </Button>
  </Tooltip>
)

/** The commit the whole workspace is shown at. */
export function CommitButton({ commit, summary, count }: { commit: string; summary?: string; count: number }) {
  const id = commit.slice(0, 7)
  return (
    <Tooltip label={summary ?? 'History'}>
      <Button size="sm" aria-label={labelOf(id, summary, changesOf(count))}>
        <GitCommitHorizontal size={14} />
        {id}
        {count > 0 && <span {...stylex.props(styles.count)}>{changesOf(count)}</span>}
      </Button>
    </Tooltip>
  )
}
