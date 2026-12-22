import * as stylex from '@stylexjs/stylex'
import { useEffect, useRef, useState } from 'react'
import { Button as AriaButton, Disclosure, DisclosurePanel, Heading } from 'react-aria-components'

import { Loading, Note } from '@/history/notes'
import type { SessionView } from '@/lib/api'
import { Button } from '@/ui/button'
import { Diff } from '@/ui/diff'
import { EmptyState } from '@/ui/feedback'
import { ChevronRight } from '@/ui/icons'
import { cls, shared } from '@/ui/styles'
import { color, motion } from '@/ui/tokens.stylex'
import { LineCounts } from './line-counts'
import { uncommittedPaths, useFileChange } from './use-file-change'

const styles = stylex.create({
  root: { height: '100%', minHeight: 0, overflow: 'auto' },
  file: { borderBottomWidth: 1, borderColor: color.line },
  header: { position: 'sticky', top: 0, zIndex: 1, display: 'flex', alignItems: 'center', gap: 8, height: 38, paddingInlineEnd: 8, backgroundColor: color.strip },
  heading: { flexGrow: 1, minWidth: 0, height: '100%' },
  toggle: { display: 'flex', alignItems: 'center', gap: 8, width: '100%', height: '100%', paddingInlineStart: 12, textAlign: 'left', fontWeight: 500 },
  chevron: { flexShrink: 0, color: color.ink3, transitionProperty: 'rotate', transitionDuration: motion.quick },
  open: { rotate: '90deg' },
})

/** Opening more than this many at once would be slow, and nobody reads them all. */
const OPEN_AT_FIRST = 20

/** The file to bring into view. A new object brings it back after scrolling away. */
export type Jump = { path: string }

type Props = {
  slug: string
  session: SessionView
  jump: Jump
  onEdit: (path: string) => void
}

/** Everything that isn't committed, file after file in one scroll, in the editor's place. */
export function ChangesPane({ slug, session, jump, onEdit }: Props) {
  const paths = uncommittedPaths(session)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const isHeld = useRef(false)

  // Files above it are still loading at first, so it is held in place until someone scrolls.
  useEffect(() => {
    if (!scroller.current || !content.current) return
    const [box, inner] = [scroller.current, content.current]
    isHeld.current = true
    const observer = new ResizeObserver(() => {
      const file = [...inner.children].find((el) => (el as HTMLElement).dataset.path === jump.path)
      if (file && isHeld.current) box.scrollTop += file.getBoundingClientRect().top - box.getBoundingClientRect().top
    })
    observer.observe(inner)
    return () => observer.disconnect()
  }, [jump])
  const letGo = () => {
    isHeld.current = false
  }

  if (paths.length === 0) return <EmptyState title="No changes">Nothing here is waiting to be committed.</EmptyState>
  return (
    <div ref={scroller} onWheel={letGo} onTouchMove={letGo} onPointerDown={letGo} onKeyDown={letGo} {...stylex.props(styles.root)}>
      <div ref={content}>
        {paths.map((path, i) => (
          <div key={path} data-path={path}>
            <ChangedFile
              slug={slug}
              session={session}
              path={path}
              startsOpen={i < OPEN_AT_FIRST}
              jump={jump.path === path ? jump : undefined}
              onEdit={session.files.some((f) => f.path === path) ? () => onEdit(path) : undefined}
            />
          </div>
        ))}
      </div>
    </div>
  )
}

type FileProps = {
  slug: string
  session: SessionView
  path: string
  startsOpen: boolean
  /** Given when this is the file to bring into view, which opens it. */
  jump?: Jump
  /** Missing if the file was deleted. */
  onEdit?: () => void
}

function ChangedFile({ slug, session, path, startsOpen, jump, onEdit }: FileProps) {
  const [isOpen, setIsOpen] = useState(startsOpen || !!jump)
  const [opened, setOpened] = useState(jump)
  if (jump !== opened) {
    setOpened(jump)
    if (jump) setIsOpen(true)
  }
  const { change, before, after, counts, isBinary, error } = useFileChange(slug, session, path, { enabled: isOpen })

  function body() {
    if (!change) return <Note>Nothing changes in this file. The commit records how its conflict was settled.</Note>
    if (isBinary) return <Note>This isn't a text file, so its changes can't be shown here.</Note>
    if (error) return <Note>Couldn't load this file: {error.message}</Note>
    if (before === undefined || after === undefined) return <Loading />
    if (before === after) return <Note>{change.from ? 'Moved without other changes.' : 'This file is empty.'}</Note>
    if (!counts) return <Note>Too much changed in this file to show here.</Note>
    return <Diff before={before} after={after} />
  }

  return (
    <section aria-label={`Changes in ${path}`}>
      <Disclosure isExpanded={isOpen} onExpandedChange={setIsOpen} className={cls(styles.file)}>
        <div {...stylex.props(styles.header)}>
          <Heading level={3} className={cls(styles.heading)}>
            <AriaButton slot="trigger" className={(s) => cls(styles.toggle, s.isFocusVisible && shared.focusInset)}>
              <ChevronRight size={12} {...stylex.props(styles.chevron, isOpen && styles.open)} />
              <span {...stylex.props(shared.truncate)}>{change?.from ? `${change.from} → ${path}` : path}</span>
              {counts && <LineCounts {...counts} />}
            </AriaButton>
          </Heading>
          {onEdit && (
            <Button size="sm" aria-label={`Edit file ${path}`} onPress={onEdit}>
              Edit file
            </Button>
          )}
        </div>
        <DisclosurePanel>{isOpen && body()}</DisclosurePanel>
      </Disclosure>
    </section>
  )
}
