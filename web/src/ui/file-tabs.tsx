import * as stylex from '@stylexjs/stylex'
import { useEffect, useRef, type ReactNode } from 'react'
import { Button, Tab, TabList, Tabs } from 'react-aria-components'

import { X } from './icons'
import { RowLink } from './link'
import { cls, shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

/** How wide the fade is where tabs run out of the row. */
const FADE = 32

const styles = stylex.create({
  keys: { display: 'contents' },
  tabs: { display: 'flex', minWidth: 0, flexGrow: 1, height: '100%', boxShadow: `inset 0 -1px ${color.line}` },
  scroller: {
    position: 'relative',
    minWidth: 0,
    overflowX: 'auto',
    scrollbarWidth: 'none',
    maskImage: 'linear-gradient(to right, transparent, black var(--fade-left, 0px), black calc(100% - var(--fade-right, 0px)), transparent)',
  },
  list: { display: 'flex', width: 'max-content', height: '100%' },
  tab: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    maxWidth: 220,
    height: '100%',
    flexShrink: 0,
    paddingRight: 6,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: color.line,
    borderBottomColor: 'transparent',
    color: color.ink3,
    cursor: 'default',
    userSelect: 'none',
    transitionProperty: 'color',
    transitionDuration: motion.quick,
  },
  hovered: { color: color.ink },
  // Covers the line under the row, so the tab and the text below it are one surface.
  selected: { color: color.ink, backgroundColor: color.panel },
  content: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, height: '100%', paddingLeft: 14, paddingRight: 6 },
  passing: { fontStyle: 'italic' },
  icon: { display: 'flex', flexShrink: 0 },
  detail: { color: color.ink3 },
  close: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 18, height: 18, borderRadius: radius.inner, color: 'inherit' },
  closeHovered: { backgroundColor: color.pressed, color: color.ink },
  hidden: { opacity: 0 },
  mark: { display: 'flex', pointerEvents: 'none' },
  dot: { width: 6, height: 6, borderRadius: radius.full, backgroundColor: color.ink3 },
})

export type OpenTab = {
  id: string
  name: string
  /** Tells it apart from others of the same name. */
  detail?: string
  icon?: ReactNode
  href?: string
  /** What is opened next takes its place. */
  isPassing?: boolean
  /** It has changes that aren't committed; the close button is a dot until pointed at. */
  isChanged?: boolean
}

type Props = {
  tabs: OpenTab[]
  /** The id of the one that is showing. */
  selected?: string
  /** Someone wants the passing tab to stay. */
  onKeep?: (id: string) => void
  onSelect: (id: string) => void
  onClose: (id: string) => void
}

/** Fades the tabs out on a side where there are more, and keeps the selected one clear of that. */
function useScroller(selected: string | undefined) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const scroller = ref.current!
    // Until someone scrolls away from it.
    let isFollowing = true
    const leave = () => void (isFollowing = false)
    const fade = () => {
      const hiddenRight = scroller.scrollWidth - scroller.clientWidth - scroller.scrollLeft
      scroller.style.setProperty('--fade-left', `${Math.min(FADE, scroller.scrollLeft)}px`)
      scroller.style.setProperty('--fade-right', `${Math.min(FADE, hiddenRight)}px`)
    }
    const observer = new ResizeObserver(() => {
      const tab = scroller.querySelector<HTMLElement>('[role=tab][aria-selected=true]')
      if (tab && isFollowing) {
        const { offsetLeft: left, offsetWidth: width } = tab
        // Less than a fade's width on either side when the row is hardly wider than the tab.
        const margin = Math.max(0, Math.min(FADE, (scroller.clientWidth - width) / 2))
        scroller.scrollLeft = Math.min(Math.max(scroller.scrollLeft, left + width + margin - scroller.clientWidth), left - margin)
      }
      fade()
    })
    observer.observe(scroller)
    observer.observe(scroller.firstElementChild!)
    scroller.addEventListener('scroll', fade, { passive: true })
    scroller.addEventListener('wheel', leave, { passive: true })
    scroller.addEventListener('touchmove', leave, { passive: true })
    return () => {
      observer.disconnect()
      scroller.removeEventListener('scroll', fade)
      scroller.removeEventListener('wheel', leave)
      scroller.removeEventListener('touchmove', leave)
    }
  }, [selected])
  return ref
}

/** What is open, as a code editor shows it: joined to the text below. */
export function FileTabs({ tabs, selected, onKeep, onSelect, onClose }: Props) {
  const scroller = useScroller(selected)
  // React Aria goes to the first tab when the one that is open has none, which it has for a moment when it was just closed.
  const isBetween = selected !== undefined && !tabs.some((tab) => tab.id === selected)
  return (
    <div
      onKeyDownCapture={(e) => {
        if (e.key !== 'Delete' && e.key !== 'Backspace') return
        // With Ctrl (Alt on macOS) held, the arrow keys focus a tab without opening it.
        const id = (e.target as HTMLElement).closest<HTMLElement>('[role=tab]')?.dataset.key
        if (id === undefined) return
        e.preventDefault()
        onClose(id)
      }}
      // The focus goes to what the tab shows, and a press would take it back from there. It still ends a name being typed.
      onMouseDownCapture={(e) => {
        e.preventDefault()
        if (document.activeElement instanceof HTMLInputElement) document.activeElement.blur()
      }}
      {...stylex.props(styles.keys)}
    >
      {/* A new one after the last tab is closed, or it still counts as focused and takes the focus from the next file. */}
      <Tabs key={tabs.length > 0 ? 'some' : 'none'} selectedKey={selected ?? ''} onSelectionChange={(key) => !isBetween && onSelect(String(key))} className={cls(styles.tabs)}>
        <div ref={scroller} {...stylex.props(styles.scroller)}>
          <TabList aria-label="Open files" items={tabs} className={cls(styles.list)}>
            {({ id, name, detail, icon, href, isPassing, isChanged }) => {
              const label = detail ? `${name} ${detail}` : name
              return (
                <Tab
                  className={(s) =>
                    cls(styles.tab, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusInset)
                  }
                >
                  {(s) => (
                    <>
                      <RowLink
                        href={href}
                        // A middle click closes a tab, as in every editor, instead of opening the link.
                        onAuxClick={(e) => {
                          if (e.button !== 1) return
                          e.preventDefault()
                          onClose(id)
                        }}
                        onDoubleClick={() => onKeep?.(id)}
                        styles={[styles.content]}
                      >
                        {icon && <span {...stylex.props(styles.icon)}>{icon}</span>}
                        <span {...stylex.props(shared.truncate, isPassing && styles.passing)}>
                          {name}
                          {detail && <span {...stylex.props(styles.detail)}> {detail}</span>}
                        </span>
                      </RowLink>
                      <Button
                        aria-label={isChanged ? `Close ${label}, not committed` : `Close ${label}`}
                        excludeFromTabOrder
                        onPress={() => onClose(id)}
                        className={(b) => cls(styles.close, b.isHovered && styles.closeHovered, !isChanged && !s.isHovered && !s.isSelected && styles.hidden)}
                      >
                        {/* Pointing swaps the two, and a press on one that goes away is no click. */}
                        <span {...stylex.props(styles.mark)}>{isChanged && !s.isHovered ? <span {...stylex.props(styles.dot)} /> : <X size={13} />}</span>
                      </Button>
                    </>
                  )}
                </Tab>
              )
            }}
          </TabList>
        </div>
      </Tabs>
    </div>
  )
}
