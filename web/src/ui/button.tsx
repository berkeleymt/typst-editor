import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Button as AriaButton, type ButtonProps as AriaButtonProps, Link, type LinkProps, ToggleButton } from 'react-aria-components'

import { Icons } from './icons'
import { Spinner } from './feedback'
import { follow } from './link'
import { cls, shared } from './styles'
import { color, motion, radius, text } from './tokens.stylex'
import { Tooltip } from './tooltip'

const styles = stylex.create({
  base: {
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
    gap: 6,
    maxWidth: '100%',
    borderRadius: radius.control,
    fontWeight: 500,
    whiteSpace: 'nowrap',
    userSelect: 'none',
    cursor: 'default',
    transitionProperty: 'background-color, color, scale',
    transitionDuration: motion.quick,
  },
  // A button also counts as pressed for as long as what it opened is open.
  down: { scale: { default: null, ':active': 0.97 } },

  primary: { backgroundColor: color.accent, color: color.onAccent },
  primaryHover: { backgroundColor: color.accentHover },
  secondary: {
    color: color.ink,
    backgroundColor: color.card,
    boxShadow: `inset 0 0 0 1px ${color.lineStrong}`,
  },
  secondaryHover: { backgroundImage: `linear-gradient(${color.hover}, ${color.hover})` },
  ghost: { color: color.ink2 },
  ghostHover: { backgroundColor: color.hover, color: color.ink },
  ghostOn: { backgroundColor: color.pressed, color: color.ink },
  danger: { backgroundColor: color.badFill, color: color.onAccent },
  dangerHover: { filter: 'brightness(0.92)' },

  /** Fits in a line of code. */
  xs: { height: 20, paddingInline: 6, fontSize: text.small, borderRadius: radius.inner },
  sm: { height: 26, paddingInline: 8, fontSize: text.small },
  md: { height: 30, paddingInline: 10, fontSize: text.body },
  lg: { height: 38, paddingInline: 16, fontSize: text.body },
  square: { aspectRatio: '1', paddingInline: 0 },

  content: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 },
  hidden: { opacity: 0 },
  spinner: { position: 'absolute' },
})

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger'
type Size = 'xs' | 'sm' | 'md' | 'lg'
type State = { isHovered: boolean; isPressed: boolean; isFocusVisible: boolean; isDisabled: boolean }

const hover = { primary: styles.primaryHover, secondary: styles.secondaryHover, ghost: styles.ghostHover, danger: styles.dangerHover }

const look = (variant: Variant, size: Size, s: State) =>
  [
    styles.base,
    styles[variant],
    styles[size],
    (s.isHovered || s.isPressed) && hover[variant],
    s.isPressed && styles.down,
    s.isFocusVisible && shared.focus,
    s.isDisabled && shared.disabled,
  ] as const

type ButtonProps = Omit<AriaButtonProps, 'className' | 'style' | 'children'> & {
  variant?: Variant
  size?: Size
  children: ReactNode
}

/** `isPending` shows a spinner without changing the button's width. */
export function Button({ variant = 'secondary', size = 'md', children, ...props }: ButtonProps) {
  return (
    <AriaButton {...props} className={(s) => cls(...look(variant, size, s))}>
      {({ isPending }) => (
        <>
          <span {...stylex.props(styles.content, isPending && styles.hidden)}>{children}</span>
          {isPending && (
            <span {...stylex.props(styles.spinner)}>
              <Spinner />
            </span>
          )}
        </>
      )}
    </AriaButton>
  )
}

type LinkButtonProps = Omit<LinkProps, 'className' | 'style' | 'children' | 'onClick' | 'onPress'> & {
  variant?: Variant
  size?: Size
  /** What a plain click does, instead of loading the address. */
  onFollow?: () => void
  children: ReactNode
}

/** A link that looks like a button. */
export function LinkButton({ variant = 'secondary', size = 'md', onFollow, children, ...props }: LinkButtonProps) {
  return (
    <Link {...props} onClickCapture={onFollow && follow(onFollow)} className={(s) => cls(...look(variant, size, s))}>
      {children}
    </Link>
  )
}

type IconButtonProps = Omit<AriaButtonProps, 'className' | 'style' | 'children' | 'aria-label'> & {
  /** What it does: the accessible name and the tooltip. */
  label: string
  keys?: string
  size?: 'xs' | 'sm' | 'md'
  side?: 'top' | 'right' | 'bottom' | 'left'
  children: ReactNode
}

export function IconButton({ label, keys, size = 'md', side, children, ...props }: IconButtonProps) {
  return (
    <Tooltip label={label} keys={keys} side={side}>
      <AriaButton {...props} aria-label={label} className={(s) => cls(...look('ghost', size, s), styles.square)}>
        {children}
      </AriaButton>
    </Tooltip>
  )
}

type IconLinkProps = Omit<LinkButtonProps, 'variant' | 'aria-label'> & Pick<IconButtonProps, 'label' | 'side'>

/** A link that looks like an icon button. */
export function IconLink({ label, size = 'md', side, onFollow, children, ...props }: IconLinkProps) {
  return (
    <Tooltip label={label} side={side}>
      <Link {...props} aria-label={label} onClickCapture={onFollow && follow(onFollow)} className={(s) => cls(...look('ghost', size, s), styles.square)}>
        {children}
      </Link>
    </Tooltip>
  )
}

type IconToggleProps = Omit<IconButtonProps, 'onPress'> & { isSelected: boolean; onChange: (selected: boolean) => void; /** Only the icon shows that it is on. */ plain?: boolean }

/** An icon button that stays on. */
export function IconToggle({ label, keys, size = 'md', side, children, isSelected, onChange, isDisabled, plain }: IconToggleProps) {
  return (
    <Tooltip label={label} keys={keys} side={side}>
      <ToggleButton
        aria-label={label}
        isSelected={isSelected}
        onChange={onChange}
        isDisabled={isDisabled}
        className={(s) => cls(...look('ghost', size, s), styles.square, s.isSelected && !plain && styles.ghostOn)}
      >
        <Icons on={isSelected}>{children}</Icons>
      </ToggleButton>
    </Tooltip>
  )
}
