import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useEffectEvent, useRef, useState } from 'react'
import { Button as AriaButton } from 'react-aria-components'

import { ApiError, type Conflict, resolveConflict, sessionQuery } from '../lib/api'
import { type Choice, type Choices, type Clash, type Keyed, type Pick, settledText, shownText, withKeys } from '../lib/clashes'
import { Button } from '../ui/button'
import { ClashText } from '../ui/clash-text'
import { Dialog } from '../ui/dialog'
import { Check, Pencil, UnfoldVertical } from '../ui/icons'
import { cls, shared } from '../ui/styles'
import { Tabs } from '../ui/tabs'
import { toast } from '../ui/toast'
import { color, font, radius, text } from '../ui/tokens.stylex'

const narrow = '@media (max-width: 800px)'

const styles = stylex.create({
  file: { display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 4 },
  top: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  note: { flexGrow: 1, color: color.ink2 },
  sides: {
    display: 'grid',
    gridTemplateColumns: { default: 'minmax(0, 1fr) 112px minmax(0, 1fr)', [narrow]: 'minmax(0, 1fr)' },
    gap: 8,
  },
  between: { display: 'flex', alignItems: 'center', justifyContent: 'center' },
  side: { display: 'flex', flexDirection: 'column', borderRadius: radius.panel, borderWidth: 1, borderColor: color.lineStrong, backgroundColor: color.panel, overflow: 'hidden' },
  picked: { borderColor: color.ok, backgroundColor: color.okSoft },
  dropped: { opacity: 0.55 },
  head: { display: 'flex', alignItems: 'center', gap: 8, minHeight: 38, paddingLeft: 12, paddingRight: 6, borderBottomWidth: 1, borderColor: color.line },
  title: { fontWeight: 550 },
  by: { color: color.ink3, fontSize: text.small },
  about: { paddingBlock: 10, paddingInline: 12, color: color.ink3 },
  tall: { maxHeight: '50vh', overflow: 'auto' },
  check: { color: color.ok },
  clash: { display: 'flex', flexDirection: 'column', gap: 8 },
  result: { borderRadius: radius.panel, borderWidth: 1, borderColor: color.line, backgroundColor: color.strip, overflow: 'hidden' },
  resultTitle: { paddingBlock: 8, paddingInline: 12, color: color.ink3, fontSize: text.small },
  fold: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    height: 28,
    paddingInline: 12,
    borderRadius: radius.control,
    fontFamily: font.ui,
    fontSize: text.small,
    color: color.ink3,
    backgroundColor: color.hover,
  },
  foldHovered: { color: color.ink, backgroundColor: color.pressed },
  progress: { marginRight: 'auto', alignSelf: 'center', color: color.ink2 },
  error: { color: color.bad },
})

type FileConflict = Conflict & { edited_by: { id: string; name: string }[] }
type Whole = 'mine' | 'theirs'
/** How a file is settled. */
type Answer = { keep: Whole } | { text: string }
/**
 * What someone picked so far: a version of each part, or of the whole file when it can't be split into parts,
 * with `of` the versions that was picked from.
 */
type Draft = { choices: Choices } | { whole: Whole; of: string }

const keyFiles = (conflicts: FileConflict[], before?: Map<string, Keyed>) =>
  new Map(conflicts.flatMap(({ path, parts, ...versions }) => (parts ? [[path, withKeys({ parts, ...versions }, before?.get(path))]] : [])))

type Props = {
  slug: string
  session: string
  branch: string
  conflicts: FileConflict[]
  isOpen: boolean
  onClose: () => void
}

/** Settles files changed both here and on the default branch. Keep it mounted while closed, so that choices aren't lost. */
export function ResolveDialog({ slug, session, branch, conflicts, isOpen, onClose }: Props) {
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<string>()
  const [drafts, setDrafts] = useState<Record<string, Draft>>({})
  const conflict = conflicts.find((c) => c.path === selected) ?? conflicts[0]

  // Follows every file, also while closed: keys carry over from one version to the next.
  const [keyed, setKeyed] = useState(() => ({ conflicts, files: keyFiles(conflicts) }))
  let { files } = keyed
  if (keyed.conflicts !== conflicts) {
    files = keyFiles(conflicts, files)
    setKeyed({ conflicts, files })
  }
  const parts = (conflict && files.get(conflict.path)?.parts) ?? null

  const isSettled = isOpen && conflicts.length === 0
  const finish = useEffectEvent(() => {
    toast({ tone: 'ok', title: 'All settled', detail: 'You can commit now.' })
    onClose()
  })
  useEffect(() => {
    if (isSettled) finish()
  }, [isSettled])


  const settle = useMutation({
    mutationFn: ({ conflict, ...choice }: { conflict: FileConflict } & Answer) =>
      resolveConflict(slug, session, conflict, choice),
    onSuccess: (_, { conflict }) => setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([path]) => path !== conflict.path))),
    // Also after a failure, which can mean that the file has changed.
    onSettled: () => queryClient.invalidateQueries(sessionQuery(slug, session)),
  })

  if (!isOpen || !conflict) return null

  const { path } = conflict
  // A file can be called `constructor`, which every object has.
  const draftIn = (all: Record<string, Draft>): Draft => (Object.hasOwn(all, path) ? all[path] : { choices: {} })
  const choicesIn = (draft: Draft) => ('choices' in draft ? draft.choices : {})
  const draft = draftIn(drafts)
  const choices = choicesIn(draft)
  const versions = JSON.stringify([conflict.mine_version, conflict.theirs_version, conflict.folder])
  const whole = 'whole' in draft && draft.of === versions ? draft.whole : undefined
  const clashes = parts?.filter((p) => p.kind === 'clash') ?? []
  const picked = clashes.filter((c) => choices[c.key]?.pick).length
  const by = conflict.edited_by.map((p) => p.name).join(', ')

  const choose = (keys: string[], choice: Choice) =>
    setDrafts((all) => {
      const old = choicesIn(draftIn(all))
      return { ...all, [path]: { choices: { ...old, ...Object.fromEntries(keys.map((key) => [key, { ...old[key], ...choice }])) } } }
    })

  let answer: Answer | null = null
  if (!parts) answer = whole ? { keep: whole } : null
  else if (picked === clashes.length) answer = { text: settledText(parts, choices) }

  const failed = settle.error && settle.variables?.conflict.path === path ? settle.error : null
  const isStale = failed instanceof ApiError && failed.status === 409

  const content = (
    <div {...stylex.props(styles.file)}>
      {failed && (
        <p role="alert" {...stylex.props(styles.error)}>
          {isStale ? `${path} changed in the meantime. Check the versions below and settle it again.` : `Couldn't settle ${path}: ${failed.message}`}
        </p>
      )}
      {parts ? (
        <>
          <div {...stylex.props(styles.top)}>
            <p {...stylex.props(styles.note)}>
              {clashes.length === 0 ? 'The two versions now fit together. Nothing is left to pick.' : 'Pick a version of each part. You can edit either one, before or after.'}
            </p>
            {clashes.length > 1 && (
              <>
                <Button size="sm" onPress={() => choose(clashes.map((c) => c.key), { pick: 'mine' })}>
                  Use all of this session's
                </Button>
                <Button size="sm" onPress={() => choose(clashes.map((c) => c.key), { pick: 'theirs' })}>
                  Use all of {branch}'s
                </Button>
              </>
            )}
          </div>
          {parts.map((part, i) =>
            part.kind === 'agreed' ? (
              <Agreed key={`${i} ${part.text}`} text={part.text} isFirst={i === 0} isLast={i === parts.length - 1} />
            ) : (
              <ClashSides
                key={part.key}
                clash={part}
                number={clashes.indexOf(part) + 1}
                count={clashes.length}
                branch={branch}
                by={by}
                choice={choices[part.key] ?? {}}
                onChoose={(choice) => choose([part.key], choice)}
              />
            ),
          )}
        </>
      ) : (
        <WholeSides conflict={conflict} branch={branch} by={by} picked={whole} onPick={(whole) => setDrafts((all) => ({ ...all, [path]: { whole, of: versions } }))} />
      )}
    </div>
  )

  return (
    <Dialog
      size="xl"
      isOpen={isOpen}
      onOpenChange={(isOpen) => !isOpen && onClose()}
      title={conflicts.length === 1 ? `${path} changed in both places` : `${conflicts.length} files changed in both places`}
      description={`Changed in this session and on ${branch}. Nothing changes until you settle the file.`}
      footer={
        <>
          <span {...stylex.props(styles.progress)}>{clashes.length > 0 && `${picked} of ${clashes.length} picked`}</span>
          <Button onPress={onClose}>Later</Button>
          <Button variant="primary" isDisabled={!answer} isPending={settle.isPending} onPress={() => answer && settle.mutate({ conflict, ...answer })}>
            Settle this file
          </Button>
        </>
      }
    >
      {conflicts.length > 1 ? (
        <Tabs label="Files to settle" value={path} onChange={setSelected} tabs={conflicts.map((c) => ({ id: c.path, label: c.path, content: c === conflict && content }))} />
      ) : (
        <div key={path}>{content}</div>
      )}
    </Dialog>
  )
}

const CONTEXT = 3

/** Lines that aren't in doubt: the few beside a clash, and the rest folded away. */
function Agreed({ text, isFirst, isLast }: { text: string; isFirst: boolean; isLast: boolean }) {
  const [isOpen, setIsOpen] = useState(false)
  const lines = shownText(text).split('\n')
  const before = isFirst ? 0 : CONTEXT
  const after = isLast ? 0 : CONTEXT
  const hidden = lines.length - before - after
  if (isOpen || hidden < 4) return <ClashText key="all" label="Same in both" initial={lines.join('\n')} />
  return (
    <>
      {before > 0 && <ClashText label="Same in both" initial={lines.slice(0, before).join('\n')} />}
      <AriaButton onPress={() => setIsOpen(true)} className={(s) => cls(styles.fold, s.isHovered && styles.foldHovered, s.isFocusVisible && shared.focusInset)}>
        <UnfoldVertical size={13} />
        {hidden} lines that aren't in conflict
      </AriaButton>
      {after > 0 && <ClashText label="Same in both" initial={lines.slice(-after).join('\n')} />}
    </>
  )
}

type ClashProps = {
  clash: Clash
  number: number
  count: number
  branch: string
  by: string
  choice: Choice
  onChoose: (choice: Choice) => void
}

function ClashSides({ clash, number, count, branch, by, choice, onChoose }: ClashProps) {
  const mine = choice.mine ?? shownText(clash.mine)
  const theirs = choice.theirs ?? shownText(clash.theirs)
  const { pick } = choice
  const side = (own: Pick) => ({ isPicked: pick === own || pick === 'both', isDropped: !!pick && pick !== own && pick !== 'both', onPick: () => onChoose({ pick: own }) })
  const result = pick && settledText([clash], { [clash.key]: choice })
  return (
    <div role="group" aria-label={`Conflict ${number} of ${count}`} {...stylex.props(styles.clash)}>
      <div {...stylex.props(styles.sides)}>
        <Side title="This session" by={by} isEditable {...side('mine')}>
          <ClashText label="This session's version" initial={mine} against={theirs} onChange={(mine) => onChoose({ mine })} />
        </Side>
        <div {...stylex.props(styles.between)}>
          <Button size="sm" aria-pressed={pick === 'both'} onPress={() => onChoose({ pick: 'both' })}>
            {pick === 'both' && <Check size={13} />}
            Keep both
          </Button>
        </div>
        <Side title={`On ${branch}`} isEditable {...side('theirs')}>
          <ClashText label={`${branch}'s version`} initial={theirs} against={mine} onChange={(theirs) => onChoose({ theirs })} />
        </Side>
      </div>
      {result !== undefined && (
        <section aria-label="Result" {...stylex.props(styles.result)}>
          <h3 {...stylex.props(styles.resultTitle)}>{result === '' ? 'These lines will be gone from the file.' : 'What the file will say'}</h3>
          {result !== '' && <ClashText key={result} label="Result" initial={shownText(result)} />}
        </section>
      )}
    </div>
  )
}

type WholeProps = { conflict: FileConflict; branch: string; by: string; picked?: Whole; onPick: (side: Whole) => void }

/** For what can't be put together from text: a deleted file, a folder, a link, an image. */
function WholeSides({ conflict, branch, by, picked, onPick }: WholeProps) {
  const { folder, path } = conflict
  const about = (side: Whole) => {
    const value = conflict[side]
    if (folder === side) return <p {...stylex.props(styles.about)}>A folder with this name.</p>
    if (value !== null) {
      return (
        <div {...stylex.props(styles.tall)}>
          <ClashText key={value} label={side === 'mine' ? "This session's version" : `${branch}'s version`} initial={shownText(value)} />
        </div>
      )
    }
    return <p {...stylex.props(styles.about)}>{conflict[`${side}_version`] === null ? 'Deleted.' : "Not a text file, so it can't be shown here."}</p>
  }
  const side = (own: Whole) => ({ isPicked: picked === own, isDropped: !!picked && picked !== own, onPick: () => onPick(own) })
  // Keeping the file would delete the branch's folder.
  const isStuck = folder === 'theirs'
  return (
    <>
      <p {...stylex.props(styles.note)}>
        {isStuck
          ? `${branch} has a folder called ${path}. To keep your file too, close this and rename it. Using ${branch}'s folder saves your file in its history.`
          : 'These versions can’t be combined, so pick one.'}
      </p>
      <div role="group" aria-label={path} {...stylex.props(styles.sides)}>
        <Side title="This session" by={by} {...side('mine')} onPick={isStuck ? undefined : side('mine').onPick}>
          {about('mine')}
        </Side>
        <div />
        <Side title={`On ${branch}`} {...side('theirs')}>
          {about('theirs')}
        </Side>
      </div>
    </>
  )
}

type SideProps = { title: string; by?: string; isEditable?: boolean; isPicked: boolean; isDropped: boolean; onPick?: () => void; children: ReactNode }

function Side({ title, by, isEditable, isPicked, isDropped, onPick, children }: SideProps) {
  const root = useRef<HTMLElement>(null)
  return (
    <section ref={root} aria-label={title} {...stylex.props(styles.side, isPicked && styles.picked, isDropped && styles.dropped)}>
      <header {...stylex.props(styles.head)}>
        <h3 {...stylex.props(styles.title)}>{title}</h3>
        <span {...stylex.props(styles.by, shared.truncate, shared.grow)}>{by}</span>
        {isEditable && (
          <Button size="sm" variant="ghost" onPress={() => root.current?.querySelector<HTMLElement>('[contenteditable]')?.focus()}>
            <Pencil size={13} />
            Edit
          </Button>
        )}
        {onPick && (
          <Button size="sm" aria-pressed={isPicked} onPress={onPick}>
            {isPicked && <Check size={13} {...stylex.props(styles.check)} />}
            Use this
          </Button>
        )}
      </header>
      {children}
    </section>
  )
}
