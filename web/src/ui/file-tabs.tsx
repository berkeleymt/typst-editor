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
  folder: { color: color.ink3 },
  close: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 18, height: 18, borderRadius: radius.inner, color: 'inherit' },
  closeHovered: { backgroundColor: color.pressed, color: color.ink },
  hidden: { opacity: 0 },
  dot: { width: 6, height: 6, borderRadius: radius.full, backgroundColor: color.ink3 },
})

/** A tab that isn't a file's. */
export type ExtraTab = {
  id: string
  name: string
  icon: ReactNode
  href?: string
  isPassing?: boolean
  onKeep?: () => void
  onSelect?: () => void
  onClose: () => void
}

/** Keeps these apart from the paths. */
const EXTRA = '\0'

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
  /** The address of each file. */
  hrefOf?: (path: string) => string
  onClose: (path: string) => void
  /** Tabs after the files. */
  extras?: ExtraTab[]
  /** The id of the one that is showing, instead of a file. */
  extra?: string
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

/** The files that are open, as a code editor shows them: joined to the text below. */
export function FileTabs({ paths, selected, changed, passing, onKeep, onSelect, hrefOf, onClose, extras = [], extra }: Props) {
  const names = paths.map((path) => path.split('/').at(-1)!)
  const showing = extra === undefined ? selected : EXTRA + extra
  const scroller = useScroller(showing)
  const items = paths.map((id, i) => ({ id, name: names[i] }))
  const extraOf = new Map(extras.map((tab) => [EXTRA + tab.id, tab]))
  for (const [id, { name }] of extraOf) items.push({ id, name })
  const close = (id: string) => (extraOf.has(id) ? extraOf.get(id)?.onClose() : onClose(id))
  const keep = (id: string) => (extraOf.has(id) ? extraOf.get(id)?.onKeep?.() : onKeep?.(id))
  const select = (id: string) => (extraOf.has(id) ? extraOf.get(id)?.onSelect?.() : onSelect(id))
  return (
    <div
      onKeyDownCapture={(e) => {
        if (e.key !== 'Delete' && e.key !== 'Backspace') return
        // With Ctrl (Alt on macOS) held, the arrow keys focus a tab without opening it.
        const path = (e.target as HTMLElement).closest<HTMLElement>('[role=tab]')?.dataset.key
        if (path === undefined) return
        e.preventDefault()
        close(path)
      }}
      {...stylex.props(styles.keys)}
    >
      {/* A new one after the last tab is closed, or it still counts as focused and takes the focus from the next file. */}
      <Tabs key={items.length > 0 ? 'some' : 'none'} selectedKey={showing ?? ''} onSelectionChange={(key) => select(String(key))} className={cls(styles.tabs)}>
        <div ref={scroller} {...stylex.props(styles.scroller)}>
          <TabList aria-label="Open files" items={items} dependencies={[changed, paths, passing, extras, hrefOf]} className={cls(styles.list)}>
            {({ id, name }) => {
              const isChanged = !!changed?.has(id)
              const other = extraOf.get(id)
              return (
                <Tab
                  className={(s) =>
                    cls(styles.tab, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusInset)
                  }
                >
                  {(s) => (
                    <>
                      <RowLink
                        href={other ? other.href : hrefOf?.(id)}
                        // A middle click closes a tab, as in every editor, instead of opening the link.
                        onAuxClick={(e) => {
                          if (e.button !== 1) return
                          e.preventDefault()
                          close(id)
                        }}
                        onDoubleClick={() => keep(id)}
                        styles={[styles.content]}
                      >
                        {other && <span {...stylex.props(styles.icon)}>{other.icon}</span>}
                        <span {...stylex.props(shared.truncate, (id === passing || other?.isPassing) && styles.passing)}>
                          {name}
                          {/* Two files of the same name are told apart by their folder. */}
                          {!other && names.filter((n) => n === name).length > 1 && (
                            <span {...stylex.props(styles.folder)}> {id.split('/').slice(0, -1).join('/') || '/'}</span>
                          )}
                        </span>
                      </RowLink>
                      <Button
                        aria-label={isChanged ? `Close ${name}, not committed` : `Close ${name}`}
                        excludeFromTabOrder
                        onPress={() => close(id)}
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
