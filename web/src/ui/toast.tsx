import * as stylex from '@stylexjs/stylex'
import {
  UNSTABLE_Toast as AriaToast,
  UNSTABLE_ToastContent as ToastContent,
  UNSTABLE_ToastQueue as ToastQueue,
  UNSTABLE_ToastRegion as ToastRegion,
} from 'react-aria-components'

import { CircleAlert, CircleCheck, X } from './icons'
import { Button, IconButton, LinkButton } from './button'
import { cls, shared } from './styles'
import { color, motion, radius } from './tokens.stylex'

type Toast = { tone: 'ok' | 'bad'; title: string; detail?: string; action?: { label: string; run: () => void; /** Where it goes, if it goes somewhere. */ href?: string }; stays?: boolean }

const queue = new ToastQueue<Toast>({ maxVisibleToasts: 3 })

/** Says how something went once the person has moved on. Failures, and what `stays`, stay until closed. */
export const toast = (content: Toast) => queue.add(content, content.tone === 'ok' && !content.stays ? { timeout: content.action ? 10_000 : 5000 } : undefined)

export const toastError = (title: string, error: unknown) =>
  toast({ tone: 'bad', title, detail: error instanceof Error ? error.message : String(error) })

const rise = stylex.keyframes({ from: { opacity: 0, translate: '0 10px' } })

const styles = stylex.create({
  region: { position: 'fixed', right: 12, bottom: 40, zIndex: 60, display: 'flex', flexDirection: 'column', gap: 8 },
  toast: {
    display: 'flex',
    alignItems: 'flex-start',
    gap: 8,
    width: 340,
    padding: 12,
    borderRadius: radius.float,
    backgroundColor: color.float,
    boxShadow: `0 0 0 1px ${color.lineStrong}`,
    animationName: rise,
    animationDuration: motion.move,
    animationTimingFunction: motion.ease,
  },
  ok: { color: color.ok },
  bad: { color: color.bad },
  title: { fontWeight: 550 },
  detail: { color: color.ink2 },
  content: { display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 8 },
})

export function Toaster() {
  return (
    <ToastRegion queue={queue} className={cls(styles.region)}>
      {({ toast: item }) => {
        const { tone, title, detail, action } = item.content
        const act = () => {
          action?.run()
          queue.close(item.key)
        }
        const Icon = tone === 'ok' ? CircleCheck : CircleAlert
        return (
          <AriaToast toast={item} className={({ isFocusVisible }) => cls(styles.toast, isFocusVisible && shared.focus)}>
            <span {...stylex.props(shared.firstLine, styles[tone])}>
              <Icon size={16} />
            </span>
            <ToastContent className={cls(shared.grow, styles.content)}>
              <div>
                <p {...stylex.props(styles.title)}>{title}</p>
                {detail && <p {...stylex.props(styles.detail)}>{detail}</p>}
              </div>
              {action &&
                (action.href ? (
                  <LinkButton size="sm" href={action.href} onFollow={act}>
                    {action.label}
                  </LinkButton>
                ) : (
                  <Button size="sm" onPress={act}>
                    {action.label}
                  </Button>
                ))}
            </ToastContent>
            <IconButton slot="close" label="Close" size="sm">
              <X size={14} />
            </IconButton>
          </AriaToast>
        )
      }}
    </ToastRegion>
  )
}
