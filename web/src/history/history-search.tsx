import * as stylex from '@stylexjs/stylex'
import { useQuery } from '@tanstack/react-query'
import { type KeyboardEvent, type ReactNode, type RefObject, useEffect, useEffectEvent, useId, useState } from 'react'
import { Input, SearchField } from 'react-aria-components'

import { fuzzyFilter } from '@/lib/fuzzy'
import { type HistoryFilter, isSameFilter, logPathsQuery, logPeopleQuery } from '@/lib/history'
import { nameOf, parentOf } from '@/lib/paths'
import { Avatar } from '@/ui/avatar'
import { IconButton } from '@/ui/button'
import { FileIcon, Folder, Search, X } from '@/ui/icons'
import { floating } from '@/ui/menu'
import { cls, shared } from '@/ui/styles'
import { color, radius, text } from '@/ui/tokens.stylex'
import { personOf } from './person'

const styles = stylex.create({
  search: { display: 'flex', flexShrink: 0, gap: 8, minHeight: 38, paddingInline: 12, borderBottomWidth: 1, borderColor: color.line, color: color.ink3 },
  icon: { flexShrink: 0, height: 37, alignContent: 'center' },
  parts: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0, paddingBlock: 6 },
  input: { flexGrow: 1, flexBasis: 130, minWidth: 0, height: 24, color: color.ink, outline: 'none', '::-webkit-search-cancel-button': { display: 'none' } },
  chip: { display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, maxWidth: '65%', flexShrink: 0, height: 24, paddingInlineStart: 8, borderRadius: radius.inner, backgroundColor: color.pressed, color: color.ink2, fontSize: text.small },
  path: { display: 'flex', minWidth: 0 },
  // Cut off at the start, since the folders next to the file tell it from others with its name.
  folder: { direction: 'rtl' },
  name: { flexShrink: 0, maxWidth: '100%' },
  found: { position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
  list: { position: 'absolute', zIndex: 1, insetInline: 8, top: 4, maxHeight: 'min(340px, calc(100% - 8px))', overflowY: 'auto', padding: 4, borderRadius: radius.float, backgroundColor: color.float, boxShadow: `0 0 0 1px ${color.lineStrong}` },
  heading: { paddingInline: 8, paddingBlock: 6, fontSize: text.small, color: color.ink3 },
  mark: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 16, color: color.ink3 },
  within: { color: color.ink3, fontSize: text.small },
  label: { flexShrink: 0, maxWidth: '100%' },
  none: { padding: 8, color: color.ink3 },
})

/** Enough to choose from; typing more finds the rest. */
const MOST = 50

/** The `@` being typed at the caret, with what follows it. */
function mentionAt(query: string, caret: number) {
  const typed = /(?:^|\s)@([^@]*)$/.exec(query.slice(0, caret))?.[1]
  return typed === undefined ? null : { typed, start: caret - typed.length - 1 }
}

const without = (query: string, start: number, end: number) => `${query.slice(0, start).trimEnd()} ${query.slice(end).trimStart()}`.trimStart()

const keyOf = (filter: HistoryFilter) => (filter.kind === 'person' ? `person ${filter.person.id ?? filter.person.name}` : `${filter.kind} ${filter.path}`)
const labelOf = (filter: HistoryFilter) => (filter.kind === 'person' ? filter.person.name : filter.kind === 'folder' ? `${filter.path}/` : filter.path)

type Props = {
  slug: string
  input: RefObject<HTMLInputElement | null>
  autoFocus: boolean
  filters: HistoryFilter[]
  onFilters: (filters: HistoryFilter[]) => void
  query: string
  onQuery: (query: string) => void
  /** What the commits are searched for: `query` without the `@` being typed. */
  onWords: (words: string) => void
  /** The words that what is listed was found by. Null while it is on its way. */
  searched: string | null
  onArrowDown: () => void
  onEnter: () => void
  onClose: () => void
  /** What was found, which the files and people to pick from cover. */
  children: ReactNode
}

/** Words to find commits by, after the files, folders and people picked with `@`. */
export function HistorySearch({ slug, input, autoFocus, filters, onFilters, query, onQuery, onWords, searched, onArrowDown, onEnter, onClose, children }: Props) {
  const [caret, setCaret] = useState(query.length)
  const [active, setActive] = useState(0)
  /** Where the `@` is that Escape closed the list of. */
  const [dismissed, setDismissed] = useState<number | null>(null)
  /** Whether Enter was pressed, for what is found by what is in the box now. */
  const [isEntered, setIsEntered] = useState(false)
  const listId = useId()
  const found = mentionAt(query, caret)
  const mention = found?.start === dismissed ? null : found

  const paths = useQuery({ ...logPathsQuery(slug), enabled: !!mention })
  const people = useQuery({ ...logPeopleQuery(slug), enabled: !!mention })
  const isLoading = paths.isPending || people.isPending
  const matching = (all: HistoryFilter[]) => {
    const left = all.filter((filter) => !filters.some((picked) => isSameFilter(picked, filter)))
    return fuzzyFilter(left, mention?.typed ?? '', labelOf).slice(0, MOST)
  }
  const folders = new Set<string>()
  for (const path of paths.data ?? []) for (let folder = parentOf(path); folder; folder = parentOf(folder)) folders.add(folder)
  const groups = mention
    ? [
        { name: 'People', options: matching((people.data ?? []).map((person) => ({ kind: 'person', person }))) },
        { name: 'Files', options: matching((paths.data ?? []).map((path) => ({ kind: 'file', path }))) },
        { name: 'Folders', options: matching([...folders].sort().map((path) => ({ kind: 'folder', path }))) },
      ].filter((group) => group.options.length > 0)
    : []
  const options = groups.flatMap((group) => group.options)
  const idOf = (option: HistoryFilter) => `${listId}-${options.indexOf(option)}`
  const current = options[Math.min(active, options.length - 1)]
  // An `@` that nothing is called is only words.
  const isListed = !!mention && (options.length > 0 || isLoading)
  const hasFailed = !!mention && !isListed && (paths.isError || people.isError)
  const words = isListed ? without(query, mention.start, caret) : query

  useEffect(() => onWords(words), [onWords, words])
  const currentId = isListed && current ? idOf(current) : undefined
  useEffect(() => {
    if (currentId) document.getElementById(currentId)?.scrollIntoView({ block: 'nearest' })
  }, [currentId])

  const enter = useEffectEvent(() => {
    setIsEntered(false)
    // Someone who went on to the commits is choosing one there.
    if (document.activeElement !== input.current) return
    if (!isListed) onEnter()
    else if (current) pick(current)
  })
  const isFound = isListed ? !isLoading : searched === words.trim()
  useEffect(() => {
    if (isEntered && isFound) enter()
  }, [isEntered, isFound])

  function filterBy(filters: HistoryFilter[]) {
    setIsEntered(false)
    onFilters(filters)
  }

  function pick(filter: HistoryFilter) {
    if (!mention) return
    filterBy([...filters, filter])
    onQuery(without(query, mention.start, caret))
    setActive(0)
    input.current?.focus()
  }

  function remove(filter: HistoryFilter) {
    filterBy(filters.filter((other) => other !== filter))
    input.current?.focus()
  }

  function onListKey(e: KeyboardEvent) {
    if (!isListed || !mention || e.nativeEvent.isComposing) return
    if (e.key === 'Escape') {
      setDismissed(mention.start)
      setIsEntered(false)
    } else if (e.key === 'ArrowDown') setActive((Math.min(active, options.length - 1) + 1) % Math.max(1, options.length))
    else if (e.key === 'ArrowUp') setActive((Math.min(active, options.length - 1) - 1 + options.length) % Math.max(1, options.length))
    else if (e.key === 'Enter' || (e.key === 'Tab' && !e.shiftKey && current)) {
      if (current) pick(current)
      else setIsEntered(true)
    } else return
    e.preventDefault()
    e.stopPropagation()
  }

  function option(filter: HistoryFilter) {
    const isActive = filter === current
    let icon: ReactNode
    if (filter.kind === 'person') icon = <Avatar person={personOf(filter.person)} size={16} />
    else icon = filter.kind === 'folder' ? <Folder size={15} /> : <FileIcon name={filter.path} size={15} />
    const parent = filter.kind === 'person' ? '' : parentOf(filter.path)
    return (
      // The keys are handled in the box, which keeps the focus.
      <div
        key={keyOf(filter)}
        id={idOf(filter)}
        role="option"
        aria-selected={isActive}
        aria-label={labelOf(filter)}
        onPointerMove={() => setActive(options.indexOf(filter))}
        onPointerDown={(e) => e.preventDefault()}
        onClick={() => pick(filter)}
        {...stylex.props(floating.item, isActive && floating.itemActive)}
      >
        <span {...stylex.props(styles.mark)}>{icon}</span>
        <span {...stylex.props(shared.truncate, styles.label)}>{filter.kind === 'person' ? filter.person.name : nameOf(filter.path)}</span>
        {parent && <span {...stylex.props(shared.truncate, styles.within)}>{parent}</span>}
      </div>
    )
  }

  return (
    <>
      <SearchField
        aria-label="Find a commit"
        autoFocus={autoFocus}
        value={query}
        onChange={(query) => {
          const caret = input.current?.selectionStart ?? query.length
          setCaret(caret)
          setActive(0)
          setIsEntered(false)
          if (mentionAt(query, caret)?.start !== dismissed) setDismissed(null)
          onQuery(query)
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') onArrowDown()
          else if (e.key === 'Enter') setIsEntered(true)
          // Not while it is held down to empty the box.
          else if (e.key === 'Backspace' && !query && !e.repeat && !e.nativeEvent.isComposing) filterBy(filters.slice(0, -1))
          // React Aria's own Escape would only empty the box.
          else if (e.key === 'Escape') onClose()
        }}
        className={cls(styles.search)}
      >
        <span {...stylex.props(styles.icon)}>
          <Search size={15} />
        </span>
        <div {...stylex.props(styles.parts)}>
          {filters.map((filter) => (
            <span key={keyOf(filter)} {...stylex.props(styles.chip)}>
              <Mention filter={filter} />
              <IconButton slot={null} label={`Remove @${labelOf(filter)}`} size="sm" onPress={() => remove(filter)}>
                <X size={11} />
              </IconButton>
            </span>
          ))}
          <Input
            ref={input}
            placeholder={filters.length > 0 ? 'Add words or @' : 'Find by words, or @ a file or person'}
            aria-autocomplete="list"
            aria-controls={isListed ? listId : undefined}
            aria-activedescendant={currentId}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? query.length)}
            onKeyDownCapture={onListKey}
            className={cls(styles.input)}
          />
        </div>
      </SearchField>
      <div {...stylex.props(styles.found)}>
        {children}
        {(isListed || hasFailed) && (
          <div id={listId} role="listbox" aria-label="Files and people" {...stylex.props(styles.list)}>
            {groups.map(({ name, options }) => (
              <div key={name} role="group" aria-label={name}>
                <div aria-hidden {...stylex.props(styles.heading)}>
                  {name}
                </div>
                {options.map(option)}
              </div>
            ))}
            {options.length === 0 && (
              <div role="status" {...stylex.props(styles.none)}>
                {hasFailed ? "Couldn't load the files and people." : 'Loading…'}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}

function Mention({ filter }: { filter: HistoryFilter }) {
  const label = labelOf(filter)
  if (filter.kind === 'person') return <span {...stylex.props(shared.truncate)}>@{label}</span>
  const parent = parentOf(filter.path)
  return (
    <span title={label} {...stylex.props(styles.path)}>
      @
      {parent && (
        <span {...stylex.props(shared.truncate, styles.folder)}>
          <bdi>{parent}/</bdi>
        </span>
      )}
      <span {...stylex.props(shared.truncate, styles.name)}>{label.slice(parent ? parent.length + 1 : 0)}</span>
    </span>
  )
}
