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

/** The tab that isn't a file's, among paths. */
const EXTRA = '\0extra'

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
  /** Something other than a file, like an old version, open in a tab after the files. It is the selected one. */
  extra?: { name: string; icon: ReactNode; onClose: () => void }
}

/** The files that are open, as a code editor shows them: joined to the text below. */
export function FileTabs({ paths, selected, changed, passing, onKeep, onSelect, onClose, extra }: Props) {
  const names = paths.map((path) => path.split('/').at(-1)!)
  const items = paths.map((id, i) => ({ id, name: names[i] }))
  if (extra) items.push({ id: EXTRA, name: extra.name })
  const close = (id: string) => (id === EXTRA ? extra?.onClose() : onClose(id))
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
      <Tabs selectedKey={extra ? EXTRA : (selected ?? '')} onSelectionChange={(key) => key !== EXTRA && onSelect(String(key))} className={cls(styles.tabs)}>
        <TabList aria-label="Open files" items={items} dependencies={[changed, paths, passing, extra]} className={cls(styles.list)}>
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
                    {id === EXTRA && <span {...stylex.props(styles.icon)}>{extra?.icon}</span>}
                    <span
                      {...stylex.props(shared.truncate, id === passing && styles.passing)}
                      onAuxClick={(e) => e.button === 1 && close(id)}
                      onDoubleClick={() => id !== EXTRA && onKeep?.(id)}
                    >
                      {name}
                      {/* Two files of the same name are told apart by their folder. */}
                      {id !== EXTRA && names.filter((n) => n === name).length > 1 && (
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
