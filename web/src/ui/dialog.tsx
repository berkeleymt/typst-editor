import * as stylex from '@stylexjs/stylex'
import { type ReactNode, useId } from 'react'
import { Dialog as AriaDialog, Heading, Modal, ModalOverlay } from 'react-aria-components'

import { X } from './icons'
import { Button, IconButton } from './button'
import { cls } from './styles'
import { color, motion, radius, text } from './tokens.stylex'

const styles = stylex.create({
  scrim: {
    position: 'fixed',
    inset: 0,
    zIndex: 40,
    display: 'flex',
    justifyContent: 'center',
    alignItems: 'flex-start',
    paddingInline: 16,
    backgroundColor: color.scrim,
    transitionProperty: 'opacity',
    transitionDuration: motion.quick,
  },
  instant: { transitionProperty: 'none' },
  faded: { opacity: 0 },
  box: {
    display: 'flex',
    width: '100%',
    borderRadius: radius.dialog,
    backgroundColor: color.float,
    boxShadow: `0 0 0 1px ${color.lineStrong}`,
    transitionProperty: 'scale, translate',
    transitionDuration: motion.move,
    transitionTimingFunction: motion.ease,
  },
  away: { scale: 0.98, translate: '0 -6px' },
  sm: { maxWidth: 384, marginTop: '18vh', maxHeight: '70vh' },
  md: { maxWidth: 460, marginTop: '16vh', maxHeight: '74vh' },
  palette: { maxWidth: 600, marginTop: '14vh', maxHeight: '78vh', overflow: 'hidden' },
  xl: { maxWidth: 1080, marginTop: '7vh', maxHeight: '86vh' },
  dialog: { display: 'flex', flexDirection: 'column', width: '100%', minHeight: 0 },
  header: { display: 'flex', alignItems: 'flex-start', gap: 16, paddingTop: 14, paddingInline: 16, paddingBottom: 12 },
  heading: { display: 'flex', flexDirection: 'column', gap: 2, flexGrow: 1, minWidth: 0 },
  title: { fontSize: text.heading, lineHeight: '24px', fontWeight: 600, letterSpacing: '-0.01em' },
  description: { color: color.ink2, textWrap: 'pretty' },
  body: { flexGrow: 1, minHeight: 0, overflow: 'auto', paddingInline: 16, paddingBottom: 16 },
  content: { display: 'flex', flexDirection: 'column', gap: 16 },
  footer: {
    display: 'flex',
    justifyContent: 'flex-end',
    gap: 8,
    paddingBlock: 12,
    paddingInline: 16,
    borderTopWidth: 1,
    borderColor: color.line,
  },
  bare: { borderTopWidth: 0, paddingTop: 4 },
})

type OverlayProps = {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  size: 'sm' | 'md' | 'palette' | 'xl'
  children: ReactNode
  isDismissable?: boolean
}

export function Overlay({ size, children, isDismissable = true, ...props }: OverlayProps) {
  return (
    <ModalOverlay
      {...props}
      isDismissable={isDismissable}
      className={(s) => cls(styles.scrim, size === 'palette' ? styles.instant : (s.isEntering || s.isExiting) && styles.faded)}
    >
      <Modal className={(s) => cls(styles.box, styles[size], size === 'palette' ? styles.instant : (s.isEntering || s.isExiting) && styles.away)}>{children}</Modal>
    </ModalOverlay>
  )
}

/** `about` is the description's id. */
function Header({ title, description, about, children }: { title: string; description?: ReactNode; about: string; children?: ReactNode }) {
  return (
    <header {...stylex.props(styles.header)}>
      <div {...stylex.props(styles.heading)}>
        <Heading slot="title" className={cls(styles.title)}>
          {title}
        </Heading>
        {description && <p id={about} {...stylex.props(styles.description)}>{description}</p>}
      </div>
      {children}
    </header>
  )
}

type DialogProps = {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description?: ReactNode
  children?: ReactNode
  footer?: ReactNode
  size?: 'md' | 'xl'
}

export function Dialog({ title, description, children, footer, size = 'md', ...props }: DialogProps) {
  const about = useId()
  return (
    <Overlay {...props} size={size}>
      <AriaDialog aria-describedby={description ? about : undefined} className={cls(styles.dialog)}>
        <Header title={title} description={description} about={about}>
          <IconButton slot="close" label="Close" keys="escape" size="sm">
            <X size={15} />
          </IconButton>
        </Header>
        {children && (
          <div {...stylex.props(styles.body)}>
            <div {...stylex.props(styles.content)}>{children}</div>
          </div>
        )}
        {footer && <footer {...stylex.props(styles.footer)}>{footer}</footer>}
      </AriaDialog>
    </Overlay>
  )
}

type ConfirmProps = {
  isOpen: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: ReactNode
  /** The verb, like "Delete file". */
  confirm: string
  onConfirm: () => void
}

/** For what can't be undone. The safe answer has the focus. */
export function ConfirmDialog({ title, description, confirm, onConfirm, ...props }: ConfirmProps) {
  const about = useId()
  return (
    <Overlay {...props} size="sm" isDismissable={false}>
      <AriaDialog role="alertdialog" aria-describedby={about} className={cls(styles.dialog)}>
        {({ close }) => (
          <>
            <Header title={title} description={description} about={about} />
            <footer {...stylex.props(styles.footer, styles.bare)}>
              <Button autoFocus onPress={close}>
                Cancel
              </Button>
              <Button
                variant="danger"
                onPress={() => {
                  onConfirm()
                  close()
                }}
              >
                {confirm}
              </Button>
            </footer>
          </>
        )}
      </AriaDialog>
    </Overlay>
  )
}
