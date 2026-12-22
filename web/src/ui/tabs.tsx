import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { SelectionIndicator, Tab, TabList, TabPanel, Tabs as AriaTabs } from 'react-aria-components'

import { cls, shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', minHeight: 0, flexGrow: 1 },
  list: { display: 'flex', gap: 2, padding: 6, borderBottomWidth: 1, borderColor: color.line, backgroundColor: color.window, flexShrink: 0 },
  tab: {
    position: 'relative',
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    height: 28,
    paddingInline: 10,
    borderRadius: radius.control,
    fontWeight: 500,
    color: color.ink3,
    cursor: 'default',
    transitionProperty: 'color',
    transitionDuration: motion.quick,
  },
  on: { color: color.ink },
  slider: {
    position: 'absolute',
    inset: 0,
    borderRadius: radius.control,
    transitionProperty: 'translate, width',
    transitionDuration: motion.move,
    transitionTimingFunction: motion.ease,
  },
  above: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 },
  panel: { flexGrow: 1, minHeight: 0, overflow: 'auto' },
})

type Props = { label: string; tabs: { id: string; label: ReactNode; content: ReactNode }[]; value?: string; onChange?: (id: string) => void }

export function Tabs({ label, tabs, value, onChange }: Props) {
  return (
    <AriaTabs selectedKey={value} onSelectionChange={(key) => onChange?.(String(key))} className={cls(styles.root)}>
      <TabList aria-label={label} className={cls(styles.list)}>
        {tabs.map((t) => (
          <Tab
            key={t.id}
            id={t.id}
            className={(s) => cls(styles.tab, (s.isSelected || s.isHovered) && styles.on, s.isFocusVisible && shared.focusInset)}
          >
            <SelectionIndicator className={cls(shared.current, styles.slider)} />
            <span {...stylex.props(styles.above)}>{t.label}</span>
          </Tab>
        ))}
      </TabList>
      {tabs.map((t) => (
        <TabPanel key={t.id} id={t.id} className={cls(styles.panel)}>
          {t.content}
        </TabPanel>
      ))}
    </AriaTabs>
  )
}
