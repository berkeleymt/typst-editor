import * as stylex from '@stylexjs/stylex'
import { Link, type LinkProps } from '@tanstack/react-router'
import type { ReactNode } from 'react'

import { shared } from './styles'
import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  list: {
    borderRadius: radius.panel,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
    overflow: 'hidden',
  },
  item: { borderTopWidth: { default: 1, ':first-child': 0 }, borderColor: color.line },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 12,
    minHeight: 56,
    paddingBlock: 8,
    paddingInline: 14,
    backgroundColor: { default: 'transparent', ':hover': color.hover },
    backgroundImage: { default: 'none', ':focus-visible': 'linear-gradient(var(--focus-row), var(--focus-row))' },
    outline: 'none',
    transitionProperty: 'background-color',
    transitionDuration: motion.quick,
  },
  icon: { display: 'grid', color: color.ink3 },
  title: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 550 },
  detail: { fontSize: text.small, lineHeight: '18px', color: color.ink3 },
  end: { display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0, color: color.ink3, fontSize: text.small },
})

export type ListRow = { id: string; link: LinkProps; icon?: ReactNode; title: string; badge?: ReactNode; detail: ReactNode; end?: ReactNode }

type Props = { label: string; rows: ListRow[] }

/** Things to open, one link per row. */
export function List({ label, rows }: Props) {
  return (
    <ul role="list" aria-label={label} {...stylex.props(styles.list)}>
      {rows.map((row) => (
        <li key={row.id} {...stylex.props(styles.item)}>
          <Link {...row.link} {...stylex.props(styles.row)}>
            {row.icon && <span {...stylex.props(styles.icon)}>{row.icon}</span>}
            <div {...stylex.props(shared.grow)}>
              <div {...stylex.props(styles.title)}>
                <span {...stylex.props(shared.truncate)}>{row.title}</span>
                {row.badge}
              </div>
              <div {...stylex.props(styles.detail, shared.truncate)}>{row.detail}</div>
            </div>
            {row.end && <div {...stylex.props(styles.end)}>{row.end}</div>}
          </Link>
        </li>
      ))}
    </ul>
  )
}
