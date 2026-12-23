import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import { color, text } from './tokens.stylex'

const styles = stylex.create({
  words: { display: 'flex', flexDirection: 'column', gap: 4 },
  title: { fontSize: text.display, lineHeight: '28px', fontWeight: 600, letterSpacing: '-0.02em' },
  about: { color: color.ink2 },
})

/** What a whole screen is, with a line about it below. */
export function PageTitle({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div {...stylex.props(styles.words)}>
      <h1 {...stylex.props(styles.title)}>{title}</h1>
      {children && <p {...stylex.props(styles.about)}>{children}</p>}
    </div>
  )
}
