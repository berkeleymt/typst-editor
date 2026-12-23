import * as stylex from '@stylexjs/stylex'
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { Menu as AriaMenu, MenuItem, MenuTrigger, Popover as AriaPopover, type PopoverProps, Separator, Text } from 'react-aria-components'
import { flushSync } from 'react-dom'

import { isMac } from '../lib/commands'
import { Check } from './icons'
import { Kbd } from './kbd'
import { RowLink } from './link'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

/** The rows in a floating box. */
export const floating = stylex.create({
  list: { padding: 4, maxHeight: 'inherit', overflow: 'auto' },
  item: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    height: 30,
    paddingInline: 8,
    borderRadius: radius.control,
    cursor: 'default',
    userSelect: 'none',
  },
  itemActive: { backgroundColor: color.pressed },
})

const styles = stylex.create({
  box: {
    minWidth: 180,
    borderRadius: radius.float,
    backgroundColor: color.float,
    boxShadow: `0 0 0 1px ${color.lineStrong}`,
    fontSize: text.body,
  },
  icon: { display: 'grid', color: color.ink3 },
  danger: { color: color.bad },
  separator: { height: 1, marginBlock: 4, marginInline: -4, backgroundColor: color.line },
  compact: { height: 26, paddingInline: 0, fontSize: text.small },
  content: { display: 'flex', alignItems: 'center', flexGrow: 1, gap: 7, height: '100%', minWidth: 0, paddingInline: 7 },
  spot: { position: 'fixed', width: 0, height: 0 },
  at: (left: number, top: number) => ({ left, top }),
})

/** The box behind menus, selects and popovers. It opens at once, without a fade. */
export function Floating(props: Omit<PopoverProps, 'className'>) {
  return (
    <AriaPopover
      offset={4}
      {...props}
      className={cls(styles.box)}
    />
  )
}

export type MenuEntry =
  | {
      label: string
      icon?: ReactNode
      keys?: string
      danger?: boolean
      disabled?: boolean
      /** Shows a tick; for settings that turn on and off. */
      checked?: boolean
      run?: () => void
      /** Where it goes, if it goes somewhere. */
      href?: string
    }
  | 'separator'

function Entries({ entries, label, autoFocus }: { entries: MenuEntry[]; label: string; autoFocus?: boolean }) {
  return (
    <AriaMenu aria-label={label} {...(autoFocus && { autoFocus })} className={cls(floating.list)}>
      {entries.map((entry, i) =>
        entry === 'separator' ? (
          <Separator key={i} className={cls(styles.separator)} />
        ) : (
          <MenuItem
            key={i}
            textValue={entry.label}
            isDisabled={entry.disabled}
            onAction={entry.run}
            className={(s) =>
              cls(floating.item, styles.compact, s.isFocused && floating.itemActive, entry.danger && styles.danger, s.isDisabled && shared.disabled)
            }
          >
            <RowLink href={entry.href} styles={[styles.content]}>
              {entry.icon && <span {...stylex.props(styles.icon, entry.danger && styles.danger)}>{entry.icon}</span>}
              <Text slot="label" {...stylex.props(shared.grow)}>
                {entry.label}
              </Text>
              {entry.checked && <Check size={14} />}
              {entry.keys && <Kbd keys={entry.keys} />}
            </RowLink>
          </MenuItem>
        ),
      )}
    </AriaMenu>
  )
}

type MenuProps = { label: string; entries: MenuEntry[]; align?: 'start' | 'end'; children: ReactNode }

/** Opens from the button inside it. */
export function Menu({ label, entries, align = 'start', children }: MenuProps) {
  return (
    <MenuTrigger>
      {children}
      <Floating placement={`bottom ${align}`}>
        <Entries entries={entries} label={label} />
      </Floating>
    </MenuTrigger>
  )
}

/** The same menu on right-click, at the pointer: spread `onContextMenu` on the target and render `menu` beside it. */
export function useContextMenu(label: string) {
  const [at, setAt] = useState<{ x: number; y: number; entries: MenuEntry[] } | null>(null)
  const [open, setOpen] = useState(false)
  const spot = useRef<HTMLSpanElement>(null)

  // While the menu is open, a layer behind it takes every click. A right click
  // elsewhere closes the menu before the browser looks up what was clicked, so
  // that the thing under the pointer can open its own menu.
  useEffect(() => {
    if (!open) return
    const closeFirst = (event: PointerEvent) => {
      const isRightClick = event.button === 2 || (isMac && event.button === 0 && event.ctrlKey)
      if (isRightClick && !(event.target as Element).closest('[role=menu]')) flushSync(() => setOpen(false))
    }
    document.addEventListener('pointerdown', closeFirst, true)
    return () => document.removeEventListener('pointerdown', closeFirst, true)
  }, [open])

  const show = (event: MouseEvent, entries: MenuEntry[]) => {
    event.preventDefault()
    setAt({ x: event.clientX, y: event.clientY, entries })
    setOpen(true)
  }
  const menu = at && (
    <>
      <span ref={spot} {...stylex.props(styles.spot, styles.at(at.x, at.y))} />
      <Floating key={`${at.x},${at.y}`} triggerRef={spot} isOpen={open} onOpenChange={setOpen} placement="bottom start" offset={2}>
        <Entries
          entries={at.entries.map((e) => (e === 'separator' ? e : { ...e, run: () => (setOpen(false), e.run?.()) }))}
          label={label}
          autoFocus
        />
      </Floating>
    </>
  )
  return { show, menu, isOpen: open }
}
