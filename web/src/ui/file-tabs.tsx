import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, Tab, TabList, Tabs } from 'react-aria-components'

import { X } from './icons'
import { cls, shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

const styles = stylex.create({
  keys: { display: 'contents' },
  tabs: { display: 'flex', minWidth: 0, flexGrow: 1, height: '100%' },
  list: { display: 'flex', height: '100%', overflowX: 'auto', scrollbarWidth: 'none' },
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
    color: color.ink3,
    cursor: 'default',
    userSelect: 'none',
    transitionProperty: 'color',
    transitionDuration: motion.quick,
  },
  rest: { flexGrow: 1, height: '100%', borderBottomWidth: 1, borderColor: color.line },
  hovered: { color: color.ink },
  // Open at the bottom, so the tab and the text below it are one surface.
  selected: { color: color.ink, backgroundColor: color.panel, borderBottomColor: 'transparent' },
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
  onClose: (path: string) => void
  /** Tabs after the files. */
  extras?: ExtraTab[]
  /** The id of the one that is showing, instead of a file. */
  extra?: string
}

/** The files that are open, as a code editor shows them: joined to the text below. */
export function FileTabs({ paths, selected, changed, passing, onKeep, onSelect, onClose, extras = [], extra }: Props) {
  const names = paths.map((path) => path.split('/').at(-1)!)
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
      <Tabs selectedKey={extra === undefined ? (selected ?? '') : EXTRA + extra} onSelectionChange={(key) => select(String(key))} className={cls(styles.tabs)}>
        <TabList aria-label="Open files" items={items} dependencies={[changed, paths, passing, extras]} className={cls(styles.list)}>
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
                    {other && <span {...stylex.props(styles.icon)}>{other.icon}</span>}
                    <span
                      {...stylex.props(shared.truncate, (id === passing || other?.isPassing) && styles.passing)}
                      onAuxClick={(e) => e.button === 1 && close(id)}
                      onDoubleClick={() => keep(id)}
                    >
                      {name}
                      {/* Two files of the same name are told apart by their folder. */}
                      {!other && names.filter((n) => n === name).length > 1 && (
                        <span {...stylex.props(styles.folder)}> {id.split('/').slice(0, -1).join('/') || '/'}</span>
                      )}
                    </span>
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
        <span {...stylex.props(styles.rest)} />
      </Tabs>
    </div>
  )
}
