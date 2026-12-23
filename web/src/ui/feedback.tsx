import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import { CircleAlert, CircleCheck, Info, TriangleAlert } from './icons'
import { shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const turn = stylex.keyframes({ to: { rotate: '360deg' } })
const breathe = stylex.keyframes({ '50%': { opacity: 0.45 } })

const styles = stylex.create({
  spinner: { animationName: turn, animationDuration: '0.8s', animationIterationCount: 'infinite', animationTimingFunction: 'linear' },
  skeleton: {
    height: 10,
    borderRadius: radius.inner,
    backgroundColor: color.pressed,
    animationName: breathe,
    animationDuration: '1.6s',
    animationIterationCount: 'infinite',
  },
  width: (width: string | number) => ({ width }),

  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 4,
    flexShrink: 0,
    height: 20,
    paddingInline: 6,
    borderRadius: radius.inner,
    fontSize: text.micro,
    fontWeight: 500,
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
  },
  banner: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingBlock: 6, paddingInline: 12 },

  empty: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 12,
    maxWidth: 300,
    margin: 'auto',
    padding: 24,
    textAlign: 'center',
    textWrap: 'pretty',
  },
  emptyIcon: { color: color.ink3 },
  emptyWords: { display: 'flex', flexDirection: 'column', gap: 4 },
  emptyTitle: { fontWeight: 550 },
  emptyText: { color: color.ink3 },
  emptyActions: { display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 8, maxWidth: '100%' },

  error: { color: color.bad },
})

const soft = stylex.create({
  neutral: { backgroundColor: color.pressed, color: color.ink2 },
  accent: { backgroundColor: color.accentSoft, color: color.accentText },
  ok: { backgroundColor: color.okSoft, color: color.ok },
  warn: { backgroundColor: color.warnSoft, color: color.warn },
  bad: { backgroundColor: color.badSoft, color: color.bad },
})
const ink = stylex.create({ ink: { color: color.ink } })

export type Tone = keyof typeof soft

export function Spinner({ size = 14 }: { size?: number }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden {...stylex.props(styles.spinner)}>
      <circle cx="8" cy="8" r="6.25" fill="none" stroke="currentColor" strokeOpacity="0.25" strokeWidth="1.75" />
      <path d="M8 1.75A6.25 6.25 0 0 1 14.25 8" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" />
    </svg>
  )
}

/** Stands in for a line of text that is loading. */
export function Skeleton({ width = '100%' }: { width?: string | number }) {
  return <div aria-hidden {...stylex.props(styles.skeleton, styles.width(width))} />
}

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return <span {...stylex.props(styles.badge, soft[tone])}>{children}</span>
}

const icons = { neutral: Info, accent: Info, ok: CircleCheck, warn: TriangleAlert, bad: CircleAlert }

/** A message about the whole pane below it, across its top. */
export function Banner({ tone = 'neutral', action, children }: { tone?: Tone; action?: ReactNode; children: ReactNode }) {
  const Icon = icons[tone]
  return (
    <div role={tone === 'bad' || tone === 'warn' ? 'alert' : 'status'} {...stylex.props(styles.banner, soft[tone])}>
      <Icon size={16} />
      <span {...stylex.props(shared.grow, ink.ink)}>{children}</span>
      {action}
    </div>
  )
}

/** Why something didn't work, beside what was tried. */
export const ErrorText = ({ children }: { children: ReactNode }) => (
  <p role="alert" {...stylex.props(styles.error)}>
    {children}
  </p>
)

type EmptyProps = { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }

export function EmptyState({ icon, title, children, action }: EmptyProps) {
  return (
    <div {...stylex.props(styles.empty)}>
      {icon && <span {...stylex.props(styles.emptyIcon)}>{icon}</span>}
      <div {...stylex.props(styles.emptyWords)}>
        <p {...stylex.props(styles.emptyTitle)}>{title}</p>
        {children && <p {...stylex.props(styles.emptyText)}>{children}</p>}
      </div>
      {action && <div {...stylex.props(styles.emptyActions)}>{action}</div>}
    </div>
  )
}
