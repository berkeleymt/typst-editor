import { useEffect, useRef, useState } from 'react'

import * as stylex from '@stylexjs/stylex'
import { Dialog, DialogTrigger } from 'react-aria-components'

import { saveSession, type SessionView } from '@/lib/api'
import type { LineCount } from '@/lib/generated/LineCount'
import { totalLines } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { Button } from '@/ui/button'
import { LineCounts } from '@/ui/line-counts'
import { Floating } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, radius, text } from '@/ui/tokens.stylex'
import { ChangesPanel, type CommitProps } from './changes-panel'
import { uncommittedPaths } from './use-file-change'

const styles = stylex.create({
  header: { display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0, height: 40, paddingInlineStart: 12, paddingInlineEnd: 8, borderBottomWidth: 1, borderColor: color.line, color: color.ink3, fontSize: text.small, whiteSpace: 'nowrap' },
  // In a narrow pane, Commit stays and this gives way: first the names, then the count.
  about: { display: 'flex', alignItems: 'center', gap: 12, flexGrow: 1, minWidth: 0, overflow: 'hidden' },
  people: (faces: number) => ({ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 1000, minWidth: faces * 19 - 3, overflow: 'hidden' }),
  faces: { display: 'flex', gap: 3, flexShrink: 0 },
  menu: { display: 'flex', flexDirection: 'column', width: 'min(348px, calc(100vw - 24px))', maxHeight: 'min(620px, 80vh)', overflowX: 'hidden', overflowY: 'auto', borderRadius: radius.float, outline: 'none' },
  body: { display: 'contents' },
})

const MAX_FACES = 4
const listOf = new Intl.ListFormat('en')

type Props = {
  session: SessionView
  /** Of each file that they are known for. */
  counts: LineCount[]
  panel: Omit<CommitProps, 'session' | 'autoFocus' | 'flush'>
}

/** Who changed how much since the last commit, and the menu that commits it. */
export function ChangesHeader({ session, counts, panel }: Props) {
  const { edited_by: people } = session
  const count = uncommittedPaths(session).length
  const faces = people.slice(0, MAX_FACES)
  const names = listOf.format(people.map((person) => person.name))
  return (
    <header aria-label="Uncommitted changes" {...stylex.props(styles.header)}>
      <div {...stylex.props(styles.about)}>
        {people.length > 0 && (
          <span title={names} {...stylex.props(styles.people(faces.length))}>
            <span aria-hidden {...stylex.props(styles.faces)}>
              {faces.map((person) => (
                <Avatar key={person.id} person={person} size={16} />
              ))}
            </span>
            <span {...stylex.props(shared.truncate)}>{names}</span>
          </span>
        )}
        <span {...stylex.props(shared.truncate)}>{count === 0 ? 'No changes' : `${count} changed ${count === 1 ? 'file' : 'files'}`}</span>
        <LineCounts {...totalLines(counts)} />
      </div>
      {count > 0 && <CommitMenu session={session} panel={panel} />}
    </header>
  )
}

function CommitMenu({ session, panel }: Pick<Props, 'session' | 'panel'>) {
  const [isOpen, setIsOpen] = useState(false)
  // Committing can finish after the menu closed, or after this left the page.
  const isShown = useRef(false)
  useEffect(() => {
    isShown.current = isOpen
    return () => void (isShown.current = false)
  }, [isOpen])
  function onOpenChange(isOpen: boolean) {
    // The menu shows what is saved. If this fails, the next autosave does it.
    if (isOpen) void saveSession(panel.slug, session.id).catch(() => {})
    setIsOpen(isOpen)
  }
  function onSelect(path: string) {
    setIsOpen(false)
    panel.onSelect(path)
  }
  return (
    <DialogTrigger isOpen={isOpen} onOpenChange={onOpenChange}>
      <Button size="sm" variant="primary">
        Commit
      </Button>
      <Floating placement="bottom end">
        <Dialog aria-label="Commit" className={cls(styles.menu)}>
          {/* A checkbox keeps the keys pressed on it to itself, Escape too. */}
          <div onKeyDownCapture={(e) => e.key === 'Escape' && !e.nativeEvent.isComposing && setIsOpen(false)} {...stylex.props(styles.body)}>
            <ChangesPanel {...panel} session={session} autoFocus onSelect={onSelect} onHeld={() => isShown.current || panel.onHeld()} />
          </div>
        </Dialog>
      </Floating>
    </DialogTrigger>
  )
}
