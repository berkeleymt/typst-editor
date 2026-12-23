import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useId } from 'react'
import {
  Checkbox as AriaCheckbox,
  type CheckboxProps,
  SelectionIndicator,
  Switch as AriaSwitch,
  type SwitchProps,
  ToggleButton,
  ToggleButtonGroup,
} from 'react-aria-components'

import { Check, Minus } from './icons'
import { cls, shared } from './styles'
import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  row: { display: 'flex', alignItems: 'center', gap: 8, width: 'fit-content' },
  spread: { width: '100%', justifyContent: 'space-between', gap: 16 },
  hinted: { display: 'flex', flexDirection: 'column', gap: 4 },
  // Clear of the switch.
  hint: { paddingInlineEnd: 44, fontSize: text.small, color: color.ink2, textWrap: 'pretty' },
  box: {
    display: 'grid',
    placeItems: 'center',
    flexShrink: 0,
    width: 16,
    height: 16,
    borderRadius: radius.inner,
    backgroundColor: color.card,
    boxShadow: `inset 0 0 0 1px ${color.lineStrong}`,
    color: color.onAccent,
    transitionProperty: 'background-color, box-shadow',
    transitionDuration: motion.quick,
  },
  boxHovered: { boxShadow: `inset 0 0 0 1px ${color.ink3}` },
  boxOn: { backgroundColor: color.accent, boxShadow: 'none' },
  quiet: { width: 14, height: 14, backgroundColor: 'transparent', color: color.ink2 },
  track: {
    flexShrink: 0,
    width: 28,
    height: 16,
    padding: 2,
    borderRadius: radius.full,
    backgroundColor: color.lineStrong,
    transitionProperty: 'background-color',
    transitionDuration: motion.move,
  },
  trackOn: { backgroundColor: color.accent },
  thumb: {
    display: 'block',
    width: 12,
    height: 12,
    borderRadius: radius.full,
    backgroundColor: 'white',
    transitionProperty: 'translate, width',
    transitionDuration: motion.move,
    transitionTimingFunction: motion.ease,
  },
  thumbOn: { translate: '12px 0' },
  group: {
    display: 'inline-flex',
    width: 'fit-content',
    height: 30,
    padding: 2,
    borderRadius: radius.control,
    backgroundColor: color.pressed,
  },
  segment: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 6,
    paddingInline: 9,
    borderRadius: radius.inner,
    fontSize: text.small,
    fontWeight: 500,
    color: color.ink2,
    cursor: 'default',
  },
  segmentOn: { color: color.ink },
  slider: {
    position: 'absolute',
    inset: 0,
    borderRadius: radius.inner,
    transitionProperty: 'translate, width',
    transitionDuration: motion.move,
    transitionTimingFunction: motion.ease,
  },
  above: { position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 },
})

type Labelled<T> = Omit<T, 'className' | 'style' | 'children'> & { children: ReactNode }

/** Without children it needs an `aria-label`. */
/** `quiet` has no fill, for a column of them next to other things. */
export function Checkbox({ children, quiet, ...props }: Partial<Labelled<CheckboxProps>> & { quiet?: boolean }) {
  return (
    <AriaCheckbox {...props} className={(s) => cls(styles.row, s.isDisabled && shared.disabled)}>
      {(s) => (
        <>
          <span
            {...stylex.props(
              styles.box,
              quiet && styles.quiet,
              s.isHovered && styles.boxHovered,
              !quiet && (s.isSelected || s.isIndeterminate) && styles.boxOn,
              s.isFocusVisible && shared.focus,
            )}
          >
            {s.isIndeterminate ? <Minus size={quiet ? 12 : 14} /> : s.isSelected && <Check size={quiet ? 12 : 14} />}
          </span>
          {children}
        </>
      )}
    </AriaCheckbox>
  )
}

/** A setting that takes effect at once; its label sits left and the switch right, with the hint below. */
export function Switch({ hint, children, ...props }: Labelled<SwitchProps> & { hint?: ReactNode }) {
  const about = useId()
  const control = (
    <AriaSwitch {...props} aria-describedby={hint ? about : props['aria-describedby']} className={(s) => cls(styles.row, styles.spread, s.isDisabled && shared.disabled)}>
      {(s) => (
        <>
          <span>{children}</span>
          <span {...stylex.props(styles.track, s.isSelected && styles.trackOn, s.isFocusVisible && shared.focus)}>
            <span {...stylex.props(styles.thumb, s.isSelected && styles.thumbOn)} />
          </span>
        </>
      )}
    </AriaSwitch>
  )
  if (!hint) return control
  return (
    <div {...stylex.props(styles.hinted)}>
      {control}
      <p id={about} {...stylex.props(styles.hint)}>
        {hint}
      </p>
    </div>
  )
}

type SegmentedProps<T extends string> = {
  label: string
  value: T
  onChange: (value: T) => void
  options: { value: T; label: ReactNode }[]
}

/** One of a few views or modes, all visible. */
export function Segmented<T extends string>({ label, value, onChange, options }: SegmentedProps<T>) {
  return (
    <ToggleButtonGroup
      aria-label={label}
      selectedKeys={[value]}
      onSelectionChange={(keys) => onChange([...keys][0] as T)}
      disallowEmptySelection
      className={cls(styles.group)}
    >
      {options.map((o) => (
        <ToggleButton
          key={o.value}
          id={o.value}
          className={(s) => cls(styles.segment, (s.isSelected || s.isHovered) && styles.segmentOn, s.isFocusVisible && shared.focus)}
        >
          <SelectionIndicator className={cls(shared.current, styles.slider)} />
          <span {...stylex.props(styles.above)}>
            {o.label}
          </span>
        </ToggleButton>
      ))}
    </ToggleButtonGroup>
  )
}
