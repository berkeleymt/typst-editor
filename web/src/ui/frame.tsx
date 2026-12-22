import * as stylex from '@stylexjs/stylex'
import { Link, type LinkProps } from '@tanstack/react-router'
import type { ReactNode } from 'react'

import { shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

const styles = stylex.create({
  window: { display: 'flex', flexDirection: 'column', height: '100%', backgroundColor: color.window },
  bar: { display: 'flex', alignItems: 'center', gap: 12, height: 46, flexShrink: 0, paddingInline: 10 },
  group: { display: 'flex', alignItems: 'center', gap: 4 },
  // No narrower than its buttons: only the `Where` in it gives up room.
  grow: { flexGrow: 1, minWidth: 'min-content' },
  body: { display: 'flex', flexGrow: 1, minHeight: 0 },
  sheet: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    marginRight: 8,
    borderRadius: radius.float,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
    overflow: 'hidden',
  },
  alone: { marginLeft: 8 },
  last: { marginBottom: 8 },

  where: { display: 'flex', alignItems: 'baseline', gap: 6, flexGrow: 1, width: 0, paddingInline: 4, minWidth: 0, whiteSpace: 'nowrap' },
  slash: { color: color.ink3 },
  parent: {
    borderRadius: radius.inner,
    color: { default: color.ink3, ':hover': color.ink },
    transitionProperty: 'color',
    transitionDuration: motion.quick,
    outline: { default: 'none', ':focus-visible': '1.5px solid var(--focus-ring)' },
    outlineOffset: 2,
  },
  owner: { color: color.ink3 },
  here: { fontWeight: 550 },
})

type FrameProps = {
  /** The title bar's contents, evenly spaced: usually a `Where`, then buttons. Things that belong together go in a `BarGroup`. */
  bar: ReactNode
  /** Beside the sheet, on the window itself: the file tree and its resize handle. */
  side?: ReactNode
  /** Below the sheet: a `StatusBar`. */
  status?: ReactNode
  children: ReactNode
}

/** Every screen: a gray window with one sheet set into it. */
export function Frame({ bar, side, status, children }: FrameProps) {
  return (
    <div {...stylex.props(styles.window)}>
      <header {...stylex.props(styles.bar)}>{bar}</header>
      <div {...stylex.props(styles.body)}>
        {side}
        <main {...stylex.props(styles.sheet, !side && styles.alone, !status && styles.last)}>{children}</main>
      </div>
      {status}
    </div>
  )
}

/** Things that sit close together in the title bar, such as a run of icon buttons. */
export function BarGroup({ grow, children }: { grow?: boolean; children: ReactNode }) {
  return <div {...stylex.props(styles.group, grow && styles.grow)}>{children}</div>
}

type WhereProps = { parents?: { label: string; link?: LinkProps }[]; here: string }

/** Where you are, with links to the screens above. A parent with no screen of its own has no link. Pushes what follows it to the right. */
export function Where({ parents = [], here }: WhereProps) {
  return (
    <nav aria-label="Location" {...stylex.props(styles.where)}>
      {parents.map(({ label, link }, i) => (
        <span key={i}>
          {link ? (
            <Link {...link} {...stylex.props(styles.parent)}>
              {label}
            </Link>
          ) : (
            <span {...stylex.props(styles.owner)}>{label}</span>
          )}
          <span aria-hidden {...stylex.props(styles.slash)}>
            {' '}
            /
          </span>
        </span>
      ))}
      <span aria-current="page" {...stylex.props(styles.here, shared.truncate)}>
        {here}
      </span>
    </nav>
  )
}
