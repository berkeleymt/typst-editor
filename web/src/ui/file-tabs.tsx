import * as stylex from '@stylexjs/stylex'
import { useEffect, useRef } from 'react'
import { Button, Tab, TabList, Tabs } from 'react-aria-components'

import { X } from './icons'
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
    gap: 6,
    maxWidth: 220,
    height: '100%',
    flexShrink: 0,
    paddingLeft: 14,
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
  passing: { fontStyle: 'italic' },
  folder: { color: color.ink3 },
  close: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 18, height: 18, borderRadius: radius.inner, color: 'inherit' },
  closeHovered: { backgroundColor: color.pressed, color: color.ink },
  hidden: { opacity: 0 },
  dot: { width: 6, height: 6, borderRadius: radius.full, backgroundColor: color.ink3 },
})

type Props = {
  paths: string[]
  selected?: string
  /** Files with changes that aren't committed; their close button is a dot until pointed at. */
  changed?: Set<string>
  /** The one tab that the next file you look at takes over. */
  passing?: string | null
  /** Someone wants the passing tab to stay. */
  onKeep?: (path: string) => void
  onSelect: (path: string) => void
  onClose: (path: string) => void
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
        scroller.scrollLeft = Math.min(Math.max(scroller.scrollLeft, left + width + FADE - scroller.clientWidth), left - FADE)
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

/** The files that are open, as a code editor shows them: joined to the text below. */
export function FileTabs({ paths, selected, changed, passing, onKeep, onSelect, onClose }: Props) {
  const names = paths.map((path) => path.split('/').at(-1)!)
  const scroller = useScroller(selected)
  return (
    <div
      onKeyDownCapture={(e) => {
        if (e.key !== 'Delete' && e.key !== 'Backspace') return
        // With Ctrl (Alt on macOS) held, the arrow keys focus a tab without opening it.
        const path = (e.target as HTMLElement).closest<HTMLElement>('[role=tab]')?.dataset.key
        if (path === undefined) return
        e.preventDefault()
        onClose(path)
      }}
      {...stylex.props(styles.keys)}
    >
      <Tabs selectedKey={selected ?? ''} onSelectionChange={(key) => onSelect(String(key))} className={cls(styles.tabs)}>
        <div ref={scroller} {...stylex.props(styles.scroller)}>
          <TabList aria-label="Open files" items={paths.map((id, i) => ({ id, name: names[i] }))} dependencies={[changed, paths, passing]} className={cls(styles.list)}>
            {({ id, name }) => {
              const isChanged = !!changed?.has(id)
              return (
                <Tab
                  className={(s) =>
                    cls(styles.tab, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusInset)
                  }
                >
                  {(s) => (
                    <>
                      <span
                        {...stylex.props(shared.truncate, id === passing && styles.passing)}
                        onAuxClick={(e) => e.button === 1 && onClose(id)}
                        onDoubleClick={() => onKeep?.(id)}
                      >
                        {name}
                        {/* Two files of the same name are told apart by their folder. */}
                        {names.filter((n) => n === name).length > 1 && (
                          <span {...stylex.props(styles.folder)}> {id.split('/').slice(0, -1).join('/') || '/'}</span>
                        )}
                      </span>
                      <Button
                        aria-label={isChanged ? `Close ${name}, not committed` : `Close ${name}`}
                        excludeFromTabOrder
                        onPress={() => onClose(id)}
                        className={(b) => cls(styles.close, b.isHovered && styles.closeHovered, !isChanged && !s.isHovered && !s.isSelected && styles.hidden)}
                      >
                        {isChanged && !s.isHovered ? <span {...stylex.props(styles.dot)} /> : <X size={13} />}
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
