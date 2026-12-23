import * as stylex from '@stylexjs/stylex'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'

import { dayName, timeOfDay } from '@/lib/dates'
import { deleteUnsent, dismissKeptText, keptInWorkspace, type KeptText, onKeptChange, type UnsentText, unsentInWorkspace } from '@/lib/live'
import { nameOf } from '@/lib/paths'
import { Button } from '@/ui/button'
import { ConfirmDialog, Dialog } from '@/ui/dialog'
import { PlainText } from '@/ui/diff'
import { Banner } from '@/ui/feedback'
import { Copy, Download, Trash2 } from '@/ui/icons'
import { shared } from '@/ui/styles'
import { toast } from '@/ui/toast'
import { color, radius, text } from '../ui/tokens.stylex'

const styles = stylex.create({
  list: { display: 'flex', flexDirection: 'column', gap: 16 },
  item: { borderRadius: radius.panel, borderWidth: 1, borderColor: color.line, overflow: 'hidden' },
  header: { display: 'flex', alignItems: 'center', gap: 8, paddingBlock: 8, paddingInline: 12, borderBottomWidth: 1, borderColor: color.line },
  detail: { fontSize: text.small, color: color.ink3 },
  text: { maxHeight: 320, overflow: 'auto', backgroundColor: color.panel },
})

type LocalText = KeptText | UnsentText

const why: Record<LocalText['reason'], string> = {
  deleted: 'The file was deleted',
  discarded: 'Editing was closed',
  'read-only': 'You could only view the workspace',
  'no-access': "You don't have access to the workspace",
}

function useKeptTexts(slug: string): KeptText[] {
  // As text, which stays equal between reads that find the same.
  const json = useSyncExternalStore(onKeptChange, () => JSON.stringify(keptInWorkspace(slug)))
  return useMemo(() => JSON.parse(json) as KeptText[], [json])
}

/** What is still ready to be sent, for someone without access. */
function useUnsentTexts(slug: string) {
  const [unsent, setUnsent] = useState<UnsentText[]>([])
  useEffect(() => {
    let isCurrent = true
    const read = () => void unsentInWorkspace(slug).then((texts) => isCurrent && setUnsent(texts))
    read()
    // An open tab may be setting some of them aside.
    const unsubscribe = onKeptChange(read)
    return () => {
      isCurrent = false
      unsubscribe()
    }
  }, [slug])
  const remove = (text: UnsentText) => {
    setUnsent((all) => all.filter((other) => other !== text))
    void deleteUnsent(text)
  }
  return { unsent, remove }
}

/** Over the editor while this browser has text that couldn't be sent. */
export function KeptTextsBanner({ slug }: { slug: string }) {
  const kept = useKeptTexts(slug)
  const [isOpen, setIsOpen] = useState(false)
  return (
    <>
      {kept.length > 0 && (
        <Banner
          tone="warn"
          action={
            <Button size="sm" onPress={() => setIsOpen(true)}>
              Show
            </Button>
          }
        >
          {kept.length === 1 ? `Your last edits to ${kept[0].path} couldn't be sent.` : `Your last edits to ${kept.length} files couldn't be sent.`}
        </Banner>
      )}
      <KeptTextsDialog kept={kept} onDelete={dismissKeptText} isOpen={isOpen && kept.length > 0} onOpenChange={setIsOpen} />
    </>
  )
}

/** The same, for a page that only says you have no access. */
export function KeptTextsButton({ slug }: { slug: string }) {
  const setAside = useKeptTexts(slug)
  const { unsent, remove } = useUnsentTexts(slug)
  const isSetAside = (text: UnsentText) => setAside.some((kept) => kept.path === text.path && kept.text === text.text)
  const kept = [...unsent.filter((text) => !isSetAside(text)), ...setAside]
  const onDelete = (text: LocalText) => {
    if (text.reason !== 'no-access') dismissKeptText(text)
    // Once read again, it can have edits that weren't there when the person chose to delete it.
    else if (unsent.includes(text)) remove(text)
  }
  const [isOpen, setIsOpen] = useState(false)
  return (
    <>
      {kept.length > 0 && <Button onPress={() => setIsOpen(true)}>Show your unsent edits</Button>}
      <KeptTextsDialog kept={kept} onDelete={onDelete} isOpen={isOpen && kept.length > 0} onOpenChange={setIsOpen} />
    </>
  )
}

function KeptTextsDialog<T extends LocalText>({ kept, onDelete, ...props }: { kept: T[]; onDelete: (kept: T) => void; isOpen: boolean; onOpenChange: (isOpen: boolean) => void }) {
  const [deleting, setDeleting] = useState<T | null>(null)
  return (
    <>
      <Dialog {...props} size="xl" title="Edits that couldn't be sent" description="Each is the whole file as you last had it. Only this browser has them.">
        <ul role="list" {...stylex.props(styles.list)}>
          {kept.map((text) => (
            <Kept key={`${text.path} ${text.at}`} kept={text} onDelete={() => setDeleting(text)} />
          ))}
        </ul>
      </Dialog>
      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(isOpen) => !isOpen && setDeleting(null)}
        title="Delete these edits?"
        description={`Your unsent text of ${deleting?.path} is nowhere else.`}
        confirm="Delete edits"
        onConfirm={() => deleting && onDelete(deleting)}
      />
    </>
  )
}

function Kept({ kept, onDelete }: { kept: LocalText; onDelete: () => void }) {
  const at = new Date(kept.at)

  async function copy() {
    try {
      await navigator.clipboard.writeText(kept.text)
      toast({ tone: 'ok', title: `Copied your text of ${kept.path}` })
    } catch {
      toast({ tone: 'bad', title: "Couldn't copy", detail: 'The browser refused. Download it instead.' })
    }
  }

  function download() {
    const url = URL.createObjectURL(new Blob([kept.text], { type: 'text/plain' }))
    const link = document.createElement('a')
    link.href = url
    link.download = nameOf(kept.path)
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }

  return (
    <li aria-label={kept.path} {...stylex.props(styles.item)}>
      <div {...stylex.props(styles.header)}>
        <div {...stylex.props(shared.grow)}>
          <p {...stylex.props(shared.inlineCode, shared.truncate)}>{kept.path}</p>
          <p {...stylex.props(styles.detail)}>
            {why[kept.reason]}. {dayName(at)} at {timeOfDay(at)}
          </p>
        </div>
        <Button size="sm" onPress={() => void copy()}>
          <Copy size={14} />
          Copy
        </Button>
        <Button size="sm" onPress={download}>
          <Download size={14} />
          Download
        </Button>
        <Button size="sm" onPress={onDelete}>
          <Trash2 size={14} />
          Delete
        </Button>
      </div>
      <div {...stylex.props(styles.text)}>
        <PlainText text={kept.text} />
      </div>
    </li>
  )
}
