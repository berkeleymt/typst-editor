import * as stylex from '@stylexjs/stylex'
import { useMemo, useSyncExternalStore } from 'react'

import { isSameWorkspace, type Leftover, leftovers, type LeftoverReason } from '@/lib/leftovers'
import { Button } from '@/ui/button'
import { PlainText } from '@/ui/diff'
import { Banner } from '@/ui/feedback'
import { Copy } from '@/ui/icons'
import { toast } from '@/ui/toast'
import { color } from '../ui/tokens.stylex'

const styles = stylex.create({
  // Together, so that the file below always has room.
  all: { flexShrink: 0, maxHeight: '50%', overflow: 'auto' },
  text: { maxHeight: 240, overflow: 'auto', backgroundColor: color.panel, borderBottomWidth: 1, borderColor: color.line },
})

const why: Record<LeftoverReason, string> = {
  deleted: 'The file was deleted.',
  discarded: 'Editing was closed.',
  'read-only': 'You can only view this workspace now.',
  'no-access': 'You no longer have access to this workspace.',
  'someone-else': 'Someone else signed in.',
}

/** The texts from a workspace that couldn't be sent. */
export function useLeftovers(slug: string): Leftover[] {
  const all = useSyncExternalStore(leftovers.subscribe, () => leftovers.all)
  return useMemo(() => all.filter((leftover) => isSameWorkspace(leftover.workspace, slug)), [all, slug])
}

/** Each with the whole file as this tab last had it, until it is dismissed. */
export const LeftoverTexts = ({ leftovers }: { leftovers: Leftover[] }) =>
  leftovers.length > 0 && (
    <div {...stylex.props(styles.all)}>
      {leftovers.map((leftover) => (
        <LeftoverText key={leftover.id} leftover={leftover} />
      ))}
    </div>
  )

function LeftoverText({ leftover }: { leftover: Leftover }) {
  const { path, text, reason } = leftover

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      toast({ tone: 'ok', title: `Copied your text of ${path}` })
    } catch {
      toast({ tone: 'bad', title: "Couldn't copy", detail: 'The browser refused. Select the text to copy it.' })
    }
  }

  return (
    <>
      <Banner
        tone="warn"
        action={
          <>
            <Button size="sm" onPress={() => void copy()}>
              <Copy size={14} />
              Copy
            </Button>
            <Button size="sm" onPress={() => leftovers.dismiss(leftover)}>
              Dismiss
            </Button>
          </>
        }
      >
        Your last edits to {path} couldn't be sent. {why[reason]} Only this browser tab has them.
      </Banner>
      <section aria-label={`Your text of ${path}`} {...stylex.props(styles.text)}>
        <PlainText text={text} />
      </section>
    </>
  )
}
