import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { GridList, GridListItem } from 'react-aria-components'

import { cls, shared } from './styles'
import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  list: {
    borderRadius: radius.panel,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
    overflow: 'hidden',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingBlock: 8,
    paddingInline: 14,
    cursor: 'default',
    borderTopWidth: { default: 1, ':first-child': 0 },
    borderColor: color.line,
    transitionProperty: 'background-color',
    transitionDuration: motion.quick,
  },
  hovered: { backgroundColor: color.hover },
  icon: { display: 'grid', color: color.ink3 },
  title: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 550 },
  detail: { fontSize: text.small, lineHeight: '18px', color: color.ink3 },
  end: { display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, color: color.ink3, fontSize: text.small },
})

export type ListRow = { id: string; icon?: ReactNode; title: string; badge?: ReactNode; detail: ReactNode; end?: ReactNode }

type Props = { label: string; rows: ListRow[]; onOpen: (id: string) => void }

/** Things to open, one per row. */
export function List({ label, rows, onOpen }: Props) {
  return (
    <GridList aria-label={label} items={rows} onAction={(id) => onOpen(String(id))} className={cls(styles.list)}>
      {(row) => (
        <GridListItem
          textValue={row.title}
          className={(s) => cls(styles.row, s.isHovered && styles.hovered, s.isFocusVisible && shared.focusRow)}
        >
          {row.icon && <span {...stylex.props(styles.icon)}>{row.icon}</span>}
          <div {...stylex.props(shared.grow)}>
            <div {...stylex.props(styles.title)}>
              <span {...stylex.props(shared.truncate)}>{row.title}</span>
              {row.badge}
            </div>
            <div {...stylex.props(styles.detail, shared.truncate)}>{row.detail}</div>
          </div>
          {row.end && <div {...stylex.props(styles.end)}>{row.end}</div>}
        </GridListItem>
      )}
    </GridList>
  )
}
