import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useState } from 'react'
import { Autocomplete, Button, Input, ListBox, ListBoxItem, SearchField, Select, SelectValue } from 'react-aria-components'

import { fuzzyFilter } from '../lib/fuzzy'
import { fieldLook } from './field'
import { Check, ChevronsUpDown } from './icons'
import { Floating, floating } from './menu'
import { cls, shared } from './styles'
import { color } from './tokens.stylex'

const styles = stylex.create({
  root: { minWidth: 0, flexGrow: 1, flexBasis: 0 },
  trigger: { display: 'flex', alignItems: 'center', gap: 6, textAlign: 'left' },
  icon: { display: 'grid', flexShrink: 0, color: color.ink3 },
  box: { display: 'flex', flexDirection: 'column', width: 300, maxHeight: 360 },
  search: { padding: 8, borderBottomWidth: 1, borderColor: color.line },
  input: { '::-webkit-search-cancel-button': { display: 'none' } },
  list: { flexGrow: 1, minHeight: 0 },
  none: { padding: 16, textAlign: 'center', color: color.ink3 },
})

export type SearchOption = { value: string; label: string; icon?: ReactNode }

type Props = {
  label: string
  placeholder: string
  value: string
  onChange: (value: string) => void
  options: SearchOption[]
}

/** A select for long lists: typing narrows them. */
export function SearchSelect({ label, placeholder, value, onChange, options }: Props) {
  const [query, setQuery] = useState('')
  const chosen = options.find((o) => o.value === value)
  // Only what can be looked through; typing finds the rest.
  const found = fuzzyFilter(options, query.trim(), (o) => o.label).slice(0, 200)

  return (
    <Select
      aria-label={label}
      value={value}
      onChange={(key) => onChange(String(key))}
      onOpenChange={() => setQuery('')}
      className={cls(styles.root)}
    >
      <Button
        className={(s) => cls(...fieldLook({ ...s, isFocused: false, isInvalid: false }), styles.trigger, s.isFocusVisible && shared.focus)}
      >
        {chosen?.icon && <span aria-hidden {...stylex.props(styles.icon)}>{chosen.icon}</span>}
        <SelectValue className={cls(shared.grow, shared.truncate)}>{chosen?.label}</SelectValue>
        <span {...stylex.props(styles.icon)}>
          <ChevronsUpDown size={14} />
        </span>
      </Button>
      <Floating placement="bottom start">
        <div {...stylex.props(styles.box)}>
          <Autocomplete inputValue={query} onInputChange={setQuery}>
            <SearchField aria-label={placeholder} autoFocus className={cls(styles.search)}>
              <Input placeholder={placeholder} className={(s) => cls(...fieldLook(s), styles.input)} />
            </SearchField>
            <ListBox
              items={found}
              renderEmptyState={() => <p {...stylex.props(styles.none)}>Nothing matches.</p>}
              className={cls(floating.list, styles.list)}
            >
              {(o) => (
                <ListBoxItem
                  id={o.value}
                  textValue={o.label}
                  className={(s) => cls(floating.item, (s.isFocused || s.isHovered) && floating.itemActive)}
                >
                  {({ isSelected }) => (
                    <>
                      {o.icon && <span aria-hidden {...stylex.props(styles.icon)}>{o.icon}</span>}
                      <span {...stylex.props(shared.grow, shared.truncate)}>{o.label}</span>
                      {isSelected && <Check size={14} />}
                    </>
                  )}
                </ListBoxItem>
              )}
            </ListBox>
          </Autocomplete>
        </div>
      </Floating>
    </Select>
  )
}
