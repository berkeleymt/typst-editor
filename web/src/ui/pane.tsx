import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useRef, useState } from 'react'
import { useMove } from 'react-aria/useMove'

import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  pane: { display: 'flex', flexDirection: 'column', minWidth: 0, minHeight: 0, overflow: 'hidden' },
  raised: {
    borderRadius: radius.panel,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
  },
  grow: { flexGrow: 1, flexBasis: 0 },
  hidden: { display: 'none' },
  fixed: (width: number) => ({ width, flexShrink: 0 }),
  header: { display: 'flex', alignItems: 'center', gap: 4, height: 38, paddingInlineStart: 12, paddingInlineEnd: 6, flexShrink: 0 },
  lined: { height: 41, borderBottomWidth: 1, borderColor: color.line, backgroundColor: color.window },
  flush: { height: 38, borderBottomWidth: 1, borderColor: color.line, backgroundColor: color.window },
  tinted: { backgroundColor: color.strip },
  bare: { borderBottomWidth: 0 },
  // A shadow takes no room, so the title stays put.
  scrolled: { boxShadow: `inset 0 -1px 0 ${color.line}` },
  title: { flexGrow: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: text.small, fontWeight: 550, color: color.ink2 },
  handle: {
    position: 'relative',
    width: 6,
    flexShrink: 0,
    cursor: 'col-resize',
    touchAction: 'none',
    '::after': {
      content: '""',
      position: 'absolute',
      insetBlock: 8,
      left: 2,
      width: 2,
      borderRadius: radius.full,
      backgroundColor: 'transparent',
      transitionProperty: 'background-color',
      transitionDuration: motion.move,
    },
  },
  // One line wide, with room around it to grab.
  divider: { width: 1, zIndex: 1, backgroundColor: color.line, '::after': { insetBlock: 0, left: -1, width: 3, borderRadius: 0 }, '::before': { content: '""', position: 'absolute', insetBlock: 0, insetInline: -4 } },
  handleLit: { '::after': { backgroundColor: color.accentText } },
  handleHover: { '::after': { backgroundColor: { default: 'transparent', ':hover': color.lineStrong } } },
})

type PaneProps = {
  /** On its own panel, or straight on the window. */
  raised?: boolean
  /** In pixels; takes the space that's left when not given. */
  width?: number
  /** Out of sight, with what is in it still running. */
  hidden?: boolean
  children: ReactNode
}

export function Pane({ raised, width, hidden, children }: PaneProps) {
  return (
    <div {...stylex.props(styles.pane, raised && styles.raised, width === undefined ? styles.grow : styles.fixed(width), hidden && styles.hidden)}>{children}</div>
  )
}

/**
 * `flush` is the height of the open files, so headers side by side make one row.
 * `scrolled` draws a line where what is below goes under a header that has none.
 */
export function PaneHeader({ title, lined, flush, tinted, bare, scrolled, children }: { title: ReactNode; lined?: boolean; flush?: boolean; tinted?: boolean; bare?: boolean; scrolled?: boolean; children?: ReactNode }) {
  const hasLine = (lined || flush) && !bare
  return (
    <div {...stylex.props(styles.header, lined && styles.lined, flush && styles.flush, tinted && styles.tinted, bare && styles.bare, scrolled && !hasLine && styles.scrolled)}>
      <div {...stylex.props(styles.title)}>{title}</div>
      {children}
    </div>
  )
}

type HandleProps = {
  label: string
  width: number
  min: number
  max: number
  onResize: (width: number) => void
  /** Which neighbor `width` measures. */
  side: 'left' | 'right'
  /** A line between two flush panes, instead of a gap between two cards. */
  divider?: boolean
}

/** Drag, or arrow keys, to share the space between two panes. */
export function ResizeHandle({ label, width, min, max, onResize, side, divider }: HandleProps) {
  const [moving, setMoving] = useState(false)
  const [focused, setFocused] = useState(false)
  // Past an end the pointer keeps going, and the edge waits for it to come back.
  const wanted = useRef(width)
  const { moveProps } = useMove({
    onMoveStart: () => {
      setMoving(true)
      wanted.current = width
    },
    onMove: ({ deltaX, pointerType }) => {
      const step = (side === 'left' ? deltaX : -deltaX) * (pointerType === 'keyboard' ? 16 : 1)
      const next = wanted.current + step
      const allowed = Math.min(max, Math.max(min, next))
      wanted.current = pointerType === 'keyboard' ? allowed : next
      onResize(allowed)
    },
    onMoveEnd: () => setMoving(false),
  })
  return (
    <div
      {...moveProps}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(width)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      onFocus={(e) => setFocused(e.target.matches(':focus-visible'))}
      onBlur={() => setFocused(false)}
      {...stylex.props(styles.handle, styles.handleHover, divider && styles.divider, (moving || focused) && styles.handleLit)}
    />
  )
}
