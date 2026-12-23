import * as stylex from '@stylexjs/stylex'
import { Link, type LinkProps } from '@tanstack/react-router'
import { Fragment, type ReactNode } from 'react'

import { shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

const styles = stylex.create({
  window: { display: 'flex', flexDirection: 'column', height: '100%', backgroundColor: color.window },
  bar: { display: 'flex', alignItems: 'center', gap: 12, height: 46, flexShrink: 0, paddingInline: 10 },
  group: { display: 'flex', alignItems: 'center', gap: 4 },
  // No narrower than its buttons: only the `Where` in it gives up room.
  grow: { flexGrow: 1, minWidth: 'min-content' },
  // The window shows around what is in it, except where the status bar is.
  body: { display: 'flex', flexGrow: 1, minHeight: 0, paddingInline: 8 },
  noStatus: { paddingBottom: 8 },
  islands: { display: 'flex', flexGrow: 1, flexBasis: 0, minWidth: 0, minHeight: 0 },
  sheet: {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 0,
    borderRadius: radius.float,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
    overflow: 'hidden',
  },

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
  here: { fontWeight: 550 },
})

type FrameProps = {
  /** The title bar's contents, evenly spaced: usually a `Where`, then buttons. Things that belong together go in a `BarGroup`. */
  bar: ReactNode
  /** Beside the children: a `raised` pane and its resize handle. */
  side?: ReactNode
  /** Below everything: a `StatusBar`. */
  status?: ReactNode
  /** The children are `raised` panes with the window between them, instead of sharing one sheet. */
  islands?: boolean
  children: ReactNode
}

/** Every screen: a gray window with one sheet set into it, or several `islands`. */
export function Frame({ bar, side, status, islands, children }: FrameProps) {
  return (
    <div {...stylex.props(styles.window)}>
      <header {...stylex.props(styles.bar)}>{bar}</header>
      <div {...stylex.props(styles.body, !status && styles.noStatus)}>
        {side}
        <main {...stylex.props(islands ? styles.islands : styles.sheet)}>{children}</main>
      </div>
      {status}
    </div>
  )
}

/** Things that sit close together in the title bar, such as a run of icon buttons. */
export function BarGroup({ grow, children }: { grow?: boolean; children: ReactNode }) {
  return <div {...stylex.props(styles.group, grow && styles.grow)}>{children}</div>
}

type WhereProps = { parents?: { label: string; link: LinkProps }[]; here: string }

/** Where you are, with links to the screens above. Pushes what follows it to the right. */
export function Where({ parents = [], here }: WhereProps) {
  return (
    <nav aria-label="Location" {...stylex.props(styles.where)}>
      {parents.map(({ label, link }, i) => (
        <Fragment key={i}>
          <Link {...link} {...stylex.props(styles.parent, shared.truncate)}>
            {label}
          </Link>
          <span aria-hidden {...stylex.props(styles.slash)}>
            /
          </span>
        </Fragment>
      ))}
      <span aria-current="page" {...stylex.props(styles.here, shared.truncate)}>
        {here}
      </span>
    </nav>
  )
}
