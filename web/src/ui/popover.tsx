import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'
import { Dialog, DialogTrigger } from 'react-aria-components'

import { Floating } from './menu'
import { cls } from './styles'

const styles = stylex.create({ body: { display: 'flex', flexDirection: 'column', gap: 10, width: 288, padding: 12 } })

type Props = { label: string; content: ReactNode; align?: 'start' | 'end'; children: ReactNode }

/** Opens from the button inside it, with the parts of `content` stacked. */
export function Popover({ label, content, align = 'end', children }: Props) {
  return (
    <DialogTrigger>
      {children}
      <Floating placement={`bottom ${align}`}>
        <Dialog aria-label={label} className={cls(styles.body)}>
          {content}
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}
