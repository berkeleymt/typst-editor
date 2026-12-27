import { useQueries } from '@tanstack/react-query'

import type { Address } from '@/lib/address'
import { logEntryQuery } from '@/lib/history'
import { nameOf, parentOf } from '@/lib/paths'
import { allTabs, type Tabs } from '@/lib/tabs'
import type { OpenTab } from '@/ui/file-tabs'
import type { ChangeKind } from '@/ui/file-tree'
import { GitCommitHorizontal, History, Search } from '@/ui/icons'

/** How each tab looks in the row. `changes` has the files that aren't committed. */
export function useOpenTabs(slug: string, tabs: Tabs, changes: Map<string, ChangeKind>, hrefOf: (address: Address) => string): OpenTab[] {
  const all = allTabs(tabs)
  const paths = new Set(all.flatMap(({ address: { show } }) => (show.kind === 'file' ? show.path : [])))
  const commits = [...new Set(all.flatMap(({ address: { commit, show } }) => (commit !== 'now' && show.kind === 'changes' ? commit : [])))]
  const entries = useQueries({ queries: commits.map((id) => logEntryQuery(slug, id)) })
  const summaries = new Map(commits.map((id, i) => [id, entries[i].data?.summary]))
  return all.map(({ id, address }) => {
    const { commit, show } = address
    const tab = { id, href: hrefOf(address), isPassing: id === tabs.passing?.id }
    if (show.kind === 'changes') {
      if (commit === 'now') return { ...tab, name: 'Uncommitted changes', icon: <GitCommitHorizontal size={14} /> }
      return { ...tab, name: summaries.get(commit) ?? commit.slice(0, 7), icon: <History size={13} /> }
    }
    if (show.kind === 'search') return { ...tab, name: show.words, detail: commit === 'now' ? undefined : commit.slice(0, 7), icon: <Search size={13} /> }
    const name = nameOf(show.path)
    const isShared = [...paths].some((path) => path !== show.path && nameOf(path) === name)
    const detail = [isShared && (parentOf(show.path) || '/'), commit !== 'now' && commit.slice(0, 7)].filter(Boolean).join(' ')
    return { ...tab, name, detail, change: commit === 'now' ? changes.get(show.path) : undefined }
  })
}
