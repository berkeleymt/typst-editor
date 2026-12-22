import * as stylex from '@stylexjs/stylex'
import { useMemo } from 'react'
import { Collection, Header, ListBox, ListBoxItem, ListBoxLoadMoreItem, ListBoxSection, Text } from 'react-aria-components'

import { dayName, timeOfDay } from '../lib/dates'
import { Avatar } from './avatar'
import { Spinner } from './feedback'
import type { Person } from './person'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  list: { padding: 6, overflow: 'auto', height: '100%' },
  // The resize handle adds the rest of the gap on the right.
  bare: { paddingTop: 0, paddingInlineStart: 8, paddingInlineEnd: 2 },
  day: { paddingInline: 8, paddingTop: 12, paddingBottom: 4, fontSize: text.small, lineHeight: '18px', fontWeight: 550, color: color.ink3 },
  item: { display: 'flex', gap: 10, paddingBlock: 7, paddingInline: 8, borderRadius: radius.control, cursor: 'default' },
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed },
  avatar: { marginTop: 1 },
  title: { display: 'block', fontWeight: 500 },
  by: { display: 'block', fontSize: text.small, lineHeight: '18px', color: color.ink3 },
  more: { display: 'grid', placeItems: 'center', height: 36, color: color.ink3 },
})

export type Version = {
  id: string
  summary: string
  author: Person
  at: Date
  /** Text that `author` replaced, by a restore, a discard or resolving a conflict. Not a commit. */
  saved?: boolean
}

type Props = {
  /** Straight on the window, in line with the file tree. */
  bare?: boolean
  versions: Version[]
  selected?: string
  onSelect: (id: string) => void
  /** Called near the end of the list when there are older versions to add. */
  onMore?: () => void
  isLoadingMore?: boolean
}

function byDay(versions: Version[]) {
  const days: { id: string; versions: Version[] }[] = []
  for (const version of versions) {
    const day = dayName(version.at)
    if (days.at(-1)?.id === day) days.at(-1)!.versions.push(version)
    else days.push({ id: day, versions: [version] })
  }
  return days
}

/** Versions by day, newest first. */
export function VersionList({ bare, versions, selected, onSelect, onMore, isLoadingMore }: Props) {
  const days = useMemo(() => byDay(versions), [versions])
  return (
    <ListBox
      aria-label="Versions"
      selectionMode="single"
      disallowEmptySelection
      // Moving with the arrow keys shows each version as you pass it.
      selectionBehavior="replace"
      selectedKeys={selected ? [selected] : []}
      onSelectionChange={(keys) => onSelect(String([...keys][0]))}
      className={cls(styles.list, bare && styles.bare)}
    >
      <Collection items={days}>
        {(day) => (
          <ListBoxSection>
            <Header className={cls(styles.day)}>{day.id}</Header>
            <Collection items={day.versions}>{(version) => <Row version={version} />}</Collection>
          </ListBoxSection>
        )}
      </Collection>
      {onMore && (
        <ListBoxLoadMoreItem onLoadMore={onMore} isLoading={isLoadingMore} className={cls(styles.more)}>
          <Spinner />
        </ListBoxLoadMoreItem>
      )}
    </ListBox>
  )
}

function Row({ version }: { version: Version }) {
  const { id, summary, author, at, saved } = version
  return (
    <ListBoxItem
      id={id}
      textValue={summary}
      className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusRow)}
    >
      <span {...stylex.props(styles.avatar)}>
        <Avatar person={author} />
      </span>
      <span {...stylex.props(shared.grow)}>
        <Text slot="label" className={cls(styles.title, shared.truncate)}>
          {summary}
        </Text>
        <Text slot="description" className={cls(styles.by, shared.truncate)}>
          {saved ? `Replaced by ${author.name}` : author.name}, {timeOfDay(at)}
        </Text>
      </span>
    </ListBoxItem>
  )
}
