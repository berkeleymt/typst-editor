import * as stylex from '@stylexjs/stylex'
import { ToggleButton, ToggleButtonGroup } from 'react-aria-components'

import { cls, shared } from '@/ui/styles'
import { color, motion, radius } from '@/ui/tokens.stylex'

const styles = stylex.create({
  root: { display: 'flex', gap: 12 },
  view: { borderRadius: radius.inner, color: color.ink3, cursor: 'default', transitionProperty: 'color', transitionDuration: motion.quick },
  on: { color: color.ink },
})

export type SideView = 'files' | 'history'

/** The heading of the sidebar, which says what is in it and switches it. */
export function SideSwitch({ view, onChange }: { view: SideView; onChange: (view: SideView) => void }) {
  return (
    <ToggleButtonGroup
      aria-label="Sidebar"
      disallowEmptySelection
      selectedKeys={[view]}
      onSelectionChange={(keys) => onChange([...keys][0] as SideView)}
      className={cls(styles.root)}
    >
      {(['files', 'history'] as const).map((id) => (
        <ToggleButton key={id} id={id} className={(s) => cls(styles.view, (s.isSelected || s.isHovered) && styles.on, s.isFocusVisible && shared.focusInset)}>
          {id === 'files' ? 'Files' : 'History'}
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}
