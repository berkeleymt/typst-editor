import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Tooltip as AriaTooltip, TooltipTrigger } from 'react-aria-components'

import { Kbd } from './kbd'
import { cls } from './styles'
import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  tip: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    maxWidth: 260,
    paddingBlock: 4,
    paddingInline: 8,
    borderRadius: radius.control,
    backgroundColor: color.float,
    boxShadow: `0 0 0 1px ${color.lineStrong}`,
    fontSize: text.small,
    lineHeight: '18px',
    transitionProperty: 'opacity',
    transitionDuration: motion.quick,
  },
  gone: { opacity: 0 },
})

type Props = {
  label: ReactNode
  keys?: string
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** One focusable element: a button, or `Focusable` around something else. */
  children: ReactNode
}

export function Tooltip({ label, keys, side = 'bottom', children }: Props) {
  return (
    <TooltipTrigger delay={450} closeDelay={60}>
      {children}
      <AriaTooltip
        placement={side}
        offset={5}
        className={({ isEntering, isExiting }) => cls(styles.tip, (isEntering || isExiting) && styles.gone)}
      >
        {label}
        {keys && <Kbd keys={keys} />}
      </AriaTooltip>
    </TooltipTrigger>
  )
}
