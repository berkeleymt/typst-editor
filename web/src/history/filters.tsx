import { useQuery } from '@tanstack/react-query'
import * as stylex from '@stylexjs/stylex'
import { useMemo } from 'react'

import { type HistoryFilter, type LogAuthor, logPathsQuery, logPeopleQuery } from '@/lib/history'
import { Avatar } from '@/ui/avatar'
import { FileText, Folder, Users } from '@/ui/icons'
import { SearchSelect, type SearchOption } from '@/ui/search-select'
import { personOf } from './person'

const styles = stylex.create({
  row: { display: 'flex', gap: 6, paddingBlock: 6, paddingInlineStart: 8, paddingInlineEnd: 2, flexShrink: 0 },
})

const ALL = 'all'

function foldersOf(paths: string[]): string[] {
  const folders = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/')
    for (let depth = 1; depth < parts.length; depth++) folders.add(parts.slice(0, depth).join('/'))
  }
  return [...folders].sort()
}

function placeOptions(paths: string[], { path, folder }: HistoryFilter): SearchOption[] {
  // The one chosen shows even before the others have loaded.
  const files = path && !paths.includes(path) ? [path, ...paths] : paths
  const folders = foldersOf(paths)
  if (folder && !folders.includes(folder)) folders.unshift(folder)
  return [
    { value: ALL, label: 'All files', icon: <FileText size={14} /> },
    ...folders.map((name) => ({ value: `folder:${name}`, label: `${name}/`, icon: <Folder size={14} /> })),
    ...files.map((name) => ({ value: `file:${name}`, label: name, icon: <FileText size={14} /> })),
  ]
}

const keyOf = (who: LogAuthor) => (who.id ? `person:${who.id}` : `author:${who.name}`)

type Props = { slug: string; filter: HistoryFilter; onChange: (filter: HistoryFilter) => void }

export function Filters({ slug, filter, onChange }: Props) {
  const paths = useQuery(logPathsQuery(slug))
  const people = useQuery(logPeopleQuery(slug))
  const { path, folder, person, author } = filter

  const places = useMemo(() => placeOptions(paths.data ?? [], { path, folder }), [paths.data, path, folder])
  const everyone = useMemo<SearchOption[]>(
    () => [
      { value: ALL, label: 'Everyone', icon: <Users size={14} /> },
      ...(people.data ?? []).map((who) => ({ value: keyOf(who), label: who.name, icon: <Avatar person={personOf(who)} size={16} /> })),
    ],
    [people.data],
  )

  return (
    <div {...stylex.props(styles.row)}>
      <SearchSelect
        label="Files"
        placeholder="Find a file or folder"
        value={path ? `file:${path}` : folder ? `folder:${folder}` : ALL}
        onChange={(value) => onChange({ person, author, path: after(value, 'file:'), folder: after(value, 'folder:') })}
        options={places}
      />
      <SearchSelect
        label="People"
        placeholder="Find a person"
        value={person ? `person:${person}` : author ? `author:${author}` : ALL}
        onChange={(value) => onChange({ path, folder, person: after(value, 'person:'), author: after(value, 'author:') })}
        options={everyone}
      />
    </div>
  )
}

const after = (value: string, prefix: string) => (value.startsWith(prefix) ? value.slice(prefix.length) : undefined)
