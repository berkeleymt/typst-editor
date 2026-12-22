import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button, ListBox, ListBoxItem, Select as AriaSelect, SelectValue } from 'react-aria-components'

import { FieldParts, fieldLook, fieldStyle } from './field'
import { Check, ChevronsUpDown } from './icons'
import { Floating, floating } from './menu'
import { cls, shared } from './styles'
import { color } from './tokens.stylex'

const styles = stylex.create({
  trigger: { display: 'flex', alignItems: 'center', gap: 6, textAlign: 'left' },
  icon: { display: 'grid', flexShrink: 0, color: color.ink3 },
  list: { minWidth: 'var(--trigger-width)' },
})

export type Option<T extends string = string> = { value: T; label: string; icon?: ReactNode }

/** The button a select opens from, showing what is chosen. */
export function Trigger({ chosen }: { chosen?: Option }) {
  return (
    <Button className={(s) => cls(...fieldLook({ ...s, isFocused: false, isInvalid: false }), styles.trigger, s.isFocusVisible && shared.focus)}>
      {chosen?.icon && <span aria-hidden {...stylex.props(styles.icon)}>{chosen.icon}</span>}
      <SelectValue className={cls(shared.grow, shared.truncate)}>{chosen?.label}</SelectValue>
      <span {...stylex.props(styles.icon)}>
        <ChevronsUpDown size={14} />
      </span>
    </Button>
  )
}

export const optionRow = ({ value, label, icon }: Option) => (
  <ListBoxItem id={value} textValue={label} className={(s) => cls(floating.item, (s.isFocused || s.isHovered) && floating.itemActive)}>
    {({ isSelected }) => (
      <>
        {icon && <span aria-hidden {...stylex.props(styles.icon)}>{icon}</span>}
        <span {...stylex.props(shared.grow, shared.truncate)}>{label}</span>
        {isSelected && <Check size={14} />}
      </>
    )}
  </ListBoxItem>
)

type Props<T extends string> = {
  /** Leave out only with an `aria-label`. */
  label?: string
  'aria-label'?: string
  hint?: ReactNode
  value: T
  onChange: (value: T) => void
  options: Option<T>[]
  isDisabled?: boolean
}

export function Select<T extends string>({ label, hint, value, onChange, options, ...props }: Props<T>) {
  return (
    <AriaSelect {...props} value={value} onChange={(key) => onChange(key as T)} className={cls(fieldStyle)}>
      <FieldParts label={label} hint={hint}>
        <Trigger chosen={options.find((o) => o.value === value)} />
      </FieldParts>
      <Floating>
        <ListBox items={options} className={cls(floating.list, styles.list)}>
          {optionRow}
        </ListBox>
      </Floating>
    </AriaSelect>
  )
}
