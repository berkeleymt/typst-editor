import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import { Skeleton } from '@/ui/feedback'
import { color } from '@/ui/tokens.stylex'

const styles = stylex.create({
  note: { paddingBlock: 12, paddingInline: 34, color: color.ink3 },
  loading: { display: 'flex', flexDirection: 'column', gap: 10, paddingBlock: 14, paddingInline: 34 },
})

/** Stands in for a file's content when there is none to show. */
export const Note = ({ children }: { children: ReactNode }) => <p {...stylex.props(styles.note)}>{children}</p>

export const Loading = () => (
  <div role="status" aria-label="Loading" {...stylex.props(styles.loading)}>
    <Skeleton width="60%" />
    <Skeleton width="45%" />
  </div>
)
