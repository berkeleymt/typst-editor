import * as stylex from '@stylexjs/stylex'
import { ListBox, ListBoxItem, Text } from 'react-aria-components'

import { Avatar } from './avatar'
import type { Person } from './person'
import { cls, shared } from './styles'
import { color, radius, text } from './tokens.stylex'

const styles = stylex.create({
  list: { padding: 6, overflow: 'auto', height: '100%' },
  item: { display: 'flex', gap: 10, paddingBlock: 7, paddingInline: 8, borderRadius: radius.control, cursor: 'default' },
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed },
  avatar: { marginTop: 1 },
  title: { display: 'block', fontWeight: 500 },
  by: { display: 'block', fontSize: text.small, lineHeight: '18px', color: color.ink3 },
})

export type Version = { id: string; summary: string; author: Person; when: string; /** Set for text that a restore or a discard replaced, which is not a commit. */ saved?: 'restore' | 'discard'
  /** Set where a conflict was resolved: the two versions that clashed, which can be opened too. */
  sides?: { id: string; by: string }[] }

const why = { restore: 'Replaced by a restore', discard: 'Discarded' }

/** A file's versions, newest first: its commits, and the text that restores and discards replaced. */
export function VersionList({ versions, selected, onSelect }: { versions: Version[]; selected: string; onSelect: (id: string) => void }) {
  return (
    <ListBox
      aria-label="Versions"
      items={versions}
      selectionMode="single"
      disallowEmptySelection
      // Moving with the arrow keys shows each version as you pass it.
      selectionBehavior="replace"
      selectedKeys={[selected]}
      onSelectionChange={(keys) => onSelect(String([...keys][0]))}
      className={cls(styles.list)}
    >
      {(v) => (
        <ListBoxItem
          textValue={v.summary}
          className={(s) => cls(styles.item, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusRow)}
        >
          <span {...stylex.props(styles.avatar)}>
            <Avatar person={v.author} />
          </span>
          <span {...stylex.props(shared.grow)}>
            <Text slot="label" className={cls(styles.title, shared.truncate)}>
              {v.summary}
            </Text>
            <Text slot="description" className={cls(styles.by, shared.truncate)}>
              {v.saved ? `${why[v.saved]}, ${v.when}` : `${v.author.name}, ${v.when}`}
            </Text>
          </span>
        </ListBoxItem>
      )}
    </ListBox>
  )
}
