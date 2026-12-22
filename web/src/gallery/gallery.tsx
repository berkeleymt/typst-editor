import * as stylex from '@stylexjs/stylex'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useEffect, useState } from 'react'

import { Monitor, Moon, Sun } from '../ui/icons'
import { Segmented } from '../ui/choice'
import { shared } from '../ui/styles'
import { Toaster } from '../ui/toast'
import { color, motion, radius, text } from '../ui/tokens.stylex'
import { Basics } from './basics'
import { Foundations } from './foundations'
import { Pieces } from './pieces'

export const pageIds = ['foundations', 'basics', 'pieces'] as const
export type PageId = (typeof pageIds)[number]

const pages = {
  foundations: { title: 'Foundations', about: 'Color, type, shape and motion. Everything else is built from these.', content: Foundations },
  basics: { title: 'Basics', about: 'The controls every screen shares. All of them work: click, tab and right-click through them.', content: Basics },
  pieces: { title: 'Editor pieces', about: 'What the editing screen is made of, on sample content. Nothing here is saved.', content: Pieces },
} satisfies Record<PageId, { title: string; about: string; content: () => ReactNode }>

const styles = stylex.create({
  shell: { display: 'flex', flexDirection: 'column', height: '100%', color: color.ink, backgroundColor: color.window },
  bar: { display: 'flex', alignItems: 'center', gap: 16, height: 44, paddingInline: 16, flexShrink: 0, borderBottomWidth: 1, borderColor: color.line },
  name: { fontWeight: 600 },
  nav: { display: 'flex', gap: 2, flexGrow: 1 },
  link: {
    display: 'flex',
    alignItems: 'center',
    height: 28,
    paddingInline: 10,
    borderRadius: radius.control,
    fontWeight: 500,
    color: color.ink3,
    backgroundColor: { default: 'transparent', ':hover': color.hover },
    transitionProperty: 'background-color, color',
    transitionDuration: motion.quick,
    outline: { default: 'none', ':focus-visible': '1.5px solid var(--focus-ring)' },
  },
  scroll: { flexGrow: 1, minHeight: 0, overflow: 'auto' },
  page: { maxWidth: 1180, marginInline: 'auto', paddingInline: 32, paddingBottom: 96 },
  intro: { paddingTop: 36, paddingBottom: 28 },
  title: { fontSize: text.display, lineHeight: '28px', fontWeight: 600, letterSpacing: '-0.02em' },
  about: { color: color.ink2, marginTop: 4 },
})

type Theme = 'system' | 'light' | 'dark'

function useTheme() {
  const [theme, setTheme] = useState(() => (localStorage.getItem('typst-editor:theme') as Theme) ?? 'system')
  useEffect(() => {
    localStorage.setItem('typst-editor:theme', theme)
    if (theme === 'system') delete document.documentElement.dataset.theme
    else document.documentElement.dataset.theme = theme
  }, [theme])
  return [theme, setTheme] as const
}

/** Every component in every state, to look at and try out. */
export function Gallery({ page }: { page: PageId }) {
  const [theme, setTheme] = useTheme()
  const { title, about, content: Content }: { title: string; about: string; content: () => ReactNode } = pages[page]
  return (
    <div {...stylex.props(styles.shell)}>
      <header {...stylex.props(styles.bar)}>
        <span {...stylex.props(styles.name)}>BMT Typst components</span>
        <nav aria-label="Pages" {...stylex.props(styles.nav)}>
          {pageIds.map((id) => (
            <Link key={id} to="/ui" search={{ page: id }} {...stylex.props(styles.link, id === page && shared.current)} aria-current={id === page ? 'page' : undefined}>
              {pages[id].title}
            </Link>
          ))}
        </nav>
        <Segmented<Theme>
          label="Theme"
          value={theme}
          onChange={setTheme}
          options={[
            { value: 'light', label: <><Sun size={14} />Light</> },
            { value: 'dark', label: <><Moon size={14} />Dark</> },
            { value: 'system', label: <><Monitor size={14} />System</> },
          ]}
        />
      </header>
      <div key={page} {...stylex.props(styles.scroll)}>
        <main {...stylex.props(styles.page)}>
          <div {...stylex.props(styles.intro)}>
            <h1 {...stylex.props(styles.title)}>{title}</h1>
            <p {...stylex.props(styles.about)}>{about}</p>
          </div>
          <Content />
        </main>
      </div>
      <Toaster />
    </div>
  )
}
