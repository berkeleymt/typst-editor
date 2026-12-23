import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import {
  Button,
  FieldError,
  Input as AriaInput,
  Label,
  SearchField as AriaSearchField,
  type SearchFieldProps,
  Text,
  TextArea,
  TextField as AriaTextField,
  type TextFieldProps,
} from 'react-aria-components'

import { Search, X } from './icons'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  field: { display: 'flex', flexDirection: 'column', gap: 6, width: '100%' },
  label: { fontSize: text.small, lineHeight: '18px', fontWeight: 500, color: color.ink2 },
  hint: { fontSize: text.small, lineHeight: '18px', color: color.ink3 },
  error: { fontSize: text.small, lineHeight: '18px', color: color.bad },
  area: { height: 'auto', minHeight: 70, maxHeight: '25vh', paddingBlock: 4, resize: 'none', fieldSizing: 'content' },
  search: { position: 'relative', width: '100%' },
  searchInput: { paddingInline: 28 },
  searchIcon: { position: 'absolute', left: 8, top: 7, color: color.ink3, pointerEvents: 'none' },
  clear: {
    position: 'absolute',
    right: 4,
    top: 4,
    display: 'grid',
    placeItems: 'center',
    width: 20,
    height: 20,
    borderRadius: radius.inner,
    color: color.ink3,
  },
  clearHovered: { backgroundColor: color.hover, color: color.ink },
  gone: { display: 'none' },
})

type State = { isHovered: boolean; isFocused: boolean; isInvalid: boolean; isDisabled: boolean }

/** A label, its control and the hint below, stacked. */
export const fieldStyle = styles.field

export const fieldLook = (s: State) =>
  [
    shared.field,
    s.isHovered && shared.fieldHovered,
    s.isFocused && shared.fieldFocused,
    s.isInvalid && shared.fieldInvalid,
    s.isDisabled && shared.disabled,
  ] as const

export function FieldParts({ label, hint, error, children }: { label?: string; hint?: ReactNode; error?: ReactNode; children: ReactNode }) {
  return (
    <>
      {label && <Label className={cls(styles.label)}>{label}</Label>}
      {children}
      {hint && !error && (
        <Text slot="description" className={cls(styles.hint)}>
          {hint}
        </Text>
      )}
      <FieldError className={cls(styles.error)}>{error}</FieldError>
    </>
  )
}

type Props = Omit<TextFieldProps, 'className' | 'style' | 'children' | 'isInvalid'> & {
  /** Leave out only with an `aria-label`. */
  label?: string
  hint?: ReactNode
  /** Marks the field wrong and says why. */
  error?: ReactNode
  placeholder?: string
  multiline?: boolean
  /** For names and paths that code refers to. */
  code?: boolean
}

export function TextField({ label, hint, error, placeholder, multiline, code, ...props }: Props) {
  return (
    <AriaTextField {...props} isInvalid={error ? true : undefined} className={cls(styles.field)}>
      <FieldParts label={label} hint={hint} error={error}>
        {multiline ? (
          <TextArea placeholder={placeholder} className={(s) => cls(...fieldLook(s), styles.area, code && shared.code)} />
        ) : (
          <AriaInput placeholder={placeholder} className={(s) => cls(...fieldLook(s), code && shared.inlineCode)} />
        )}
      </FieldParts>
    </AriaTextField>
  )
}

export function SearchField({ placeholder, ...props }: Omit<SearchFieldProps, 'className' | 'style' | 'children'> & { placeholder?: string }) {
  return (
    <AriaSearchField {...props} className={cls(styles.search)}>
      {({ isEmpty }) => (
        <>
          <AriaInput placeholder={placeholder} className={(s) => cls(...fieldLook(s), styles.searchInput)} />
          <Search size={14} {...stylex.props(styles.searchIcon)} />
          <Button className={({ isHovered }) => cls(styles.clear, isHovered && styles.clearHovered, isEmpty && styles.gone)}>
            <X size={12} />
          </Button>
        </>
      )}
    </AriaSearchField>
  )
}
