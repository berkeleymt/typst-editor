import * as stylex from '@stylexjs/stylex'
import type { HTMLAttributes, MouseEvent } from 'react'

const styles = stylex.create({ row: { cursor: 'inherit', outline: 'none' } })

type Click = Pick<MouseEvent, 'button' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>

/** Opens a new tab or window, downloads, or shows the browser's menu. */
const isForBrowser = (e: Click) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey

/**
 * For a link's `onClickCapture`: a plain click does `go` instead of loading the
 * page again. React Aria's `onClick` misses the click the browser makes for Enter.
 */
export const follow = (go: () => void) => (e: MouseEvent) => {
  if (isForBrowser(e)) return
  e.preventDefault()
  go()
}

const leaveToBrowser = (e: MouseEvent) => {
  if (isForBrowser(e)) e.stopPropagation()
}

type RowLinkProps = Pick<HTMLAttributes<HTMLElement>, 'title' | 'onAuxClick' | 'onDoubleClick' | 'children'> & { href?: string; styles?: (stylex.StyleXStyles | false | undefined)[] }

/**
 * What is in a row of a React Aria list, tree, menu or tab list, as a link. The
 * row does what a plain click and the keyboard do; the browser does the rest.
 * Nothing in a link can be a button. Without an `href` it is not a link.
 */
export function RowLink({ href, styles: look = [], children, ...props }: RowLinkProps) {
  if (href === undefined) {
    return (
      <span {...props} {...stylex.props(...look)}>
        {children}
      </span>
    )
  }
  return (
    <a
      {...props}
      href={href}
      tabIndex={-1}
      // Dragging takes the row, not the link.
      draggable={false}
      // Keeps the arrow keys from stopping here on their way to the row's buttons.
      data-react-aria-prevent-focus
      onPointerDown={leaveToBrowser}
      onMouseDown={(e) => {
        if (e.button !== 0 || !isForBrowser(e)) return
        e.stopPropagation()
        // The focus stays where it was.
        e.preventDefault()
      }}
      onPointerUp={leaveToBrowser}
      onClick={(e) => {
        if (isForBrowser(e)) return e.stopPropagation()
        e.preventDefault()
        // Pressing the mouse focused the link. Passing that on any earlier would keep the row from being dragged.
        if (document.activeElement === e.currentTarget) e.currentTarget.closest<HTMLElement>('[data-key][tabindex]')?.focus({ preventScroll: true })
      }}
      {...stylex.props(styles.row, ...look)}
    >
      {children}
    </a>
  )
}
