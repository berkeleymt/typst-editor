import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, ListBox, ListBoxItem, Select as AriaSelect, SelectValue } from 'react-aria-components'

import { Check, ChevronsUpDown } from './icons'
import { FieldParts, fieldLook } from './field'
import { Floating, floating } from './menu'
import { cls, shared } from './styles'
import { color } from './tokens.stylex'

const styles = stylex.create({
  field: { display: 'flex', flexDirection: 'column', gap: 6, width: '100%' },
  trigger: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, textAlign: 'left' },
  chevron: { color: color.ink3 },
  list: { minWidth: 'var(--trigger-width)' },
})

type Props<T extends string> = {
  /** Leave out only with an `aria-label`. */
  label?: string
  'aria-label'?: string
  hint?: ReactNode
  value: T
  onChange: (value: T) => void
  options: { value: T; label: string }[]
  isDisabled?: boolean
}

export function Select<T extends string>({ label, hint, value, onChange, options, ...props }: Props<T>) {
  return (
    <AriaSelect {...props} value={value} onChange={(key) => onChange(key as T)} className={cls(styles.field)}>
      <FieldParts label={label} hint={hint}>
        <Button
          className={(s) => cls(...fieldLook({ ...s, isFocused: false, isInvalid: false }), styles.trigger, s.isFocusVisible && shared.focus)}
        >
          <SelectValue className={cls(shared.truncate)} />
          <ChevronsUpDown size={14} {...stylex.props(styles.chevron)} />
        </Button>
      </FieldParts>
      <Floating>
        <ListBox items={options} className={cls(floating.list, styles.list)}>
          {(o) => (
            <ListBoxItem
              id={o.value}
              textValue={o.label}
              className={(s) => cls(floating.item, (s.isFocused || s.isHovered) && floating.itemActive)}
            >
              {({ isSelected }) => (
                <>
                  <span {...stylex.props(shared.grow)}>{o.label}</span>
                  {isSelected && <Check size={14} />}
                </>
              )}
            </ListBoxItem>
          )}
        </ListBox>
      </Floating>
    </AriaSelect>
  )
}
