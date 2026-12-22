import * as stylex from '@stylexjs/stylex'
import type { ReactNode } from 'react'

import { color, radius, text } from '../ui/tokens.stylex'

const styles = stylex.create({
  section: { display: 'grid', gridTemplateColumns: { default: '180px minmax(0, 1fr)', '@media (max-width: 900px)': '1fr' }, gap: 24, paddingBlock: 28, borderTopWidth: 1, borderColor: color.line },
  words: { display: 'flex', flexDirection: 'column', gap: 4 },
  title: { fontSize: text.heading, fontWeight: 600, letterSpacing: '-0.01em' },
  note: { color: color.ink3, textWrap: 'pretty' },
  body: { display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 },
  top: { alignItems: 'flex-start' },
  panel: { borderRadius: radius.panel, borderWidth: 1, borderColor: color.line, backgroundColor: color.panel, overflow: 'hidden' },
  size: (width: number | string, height: number | string) => ({ width, height, maxWidth: '100%' }),
  column: { display: 'flex', flexDirection: 'column' },
})

export function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section {...stylex.props(styles.section)}>
      <div {...stylex.props(styles.words)}>
        <h2 {...stylex.props(styles.title)}>{title}</h2>
        {note && <p {...stylex.props(styles.note)}>{note}</p>}
      </div>
      <div {...stylex.props(styles.body)}>{children}</div>
    </section>
  )
}

export const Row = ({ top, children }: { top?: boolean; children: ReactNode }) => (
  <div {...stylex.props(styles.row, top && styles.top)}>{children}</div>
)

export const Panel = ({ width = '100%', height = 'auto', children }: { width?: number | string; height?: number | string; children: ReactNode }) => (
  <div {...stylex.props(styles.panel, styles.column, styles.size(width, height))}>{children}</div>
)
