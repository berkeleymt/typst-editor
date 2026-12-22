import * as stylex from '@stylexjs/stylex'

import { color, text } from '@/ui/tokens.stylex'

const styles = stylex.create({
  counts: { display: 'flex', flexShrink: 0, gap: 3, fontSize: text.small, fontVariantNumeric: 'tabular-nums' },
  added: { color: color.ok },
  removed: { color: color.bad },
})

/** How many lines a change adds and removes. */
export function LineCounts({ added, removed }: { added: number; removed: number }) {
  if (added === 0 && removed === 0) return null
  return (
    <span role="img" aria-label={`${added} added, ${removed} removed`} {...stylex.props(styles.counts)}>
      {added > 0 && <span {...stylex.props(styles.added)}>+{added}</span>}
      {removed > 0 && <span {...stylex.props(styles.removed)}>−{removed}</span>}
    </span>
  )
}
