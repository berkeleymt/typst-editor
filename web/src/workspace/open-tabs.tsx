import { useQueries } from '@tanstack/react-query'

import { type Address, keyOf } from '@/lib/address'
import { logEntryQuery } from '@/lib/history'
import { nameOf, parentOf } from '@/lib/paths'
import { allTabs, type Tabs } from '@/lib/tabs'
import type { OpenTab } from '@/ui/file-tabs'
import { GitCommitHorizontal, History, Search } from '@/ui/icons'

/** How each tab looks in the row. `changed` has the files that aren't committed. */
export function useOpenTabs(slug: string, tabs: Tabs, changed: { has: (path: string) => boolean }, hrefOf: (address: Address) => string): (OpenTab & { address: Address })[] {
  const all = allTabs(tabs).map(({ address }) => address)
  const paths = new Set(all.flatMap(({ show }) => (show.kind === 'file' ? show.path : [])))
  const commits = [...new Set(all.flatMap(({ commit, show }) => (commit !== 'now' && show.kind === 'changes' ? commit : [])))]
  const entries = useQueries({ queries: commits.map((id) => logEntryQuery(slug, id)) })
  return all.map((address) => {
    const { commit, show } = address
    const tab = { id: keyOf(address), address, href: hrefOf(address), isPassing: address === tabs.passing?.address }
    if (show.kind === 'changes') {
      if (commit === 'now') return { ...tab, name: 'Uncommitted changes', icon: <GitCommitHorizontal size={14} /> }
      return { ...tab, name: entries[commits.indexOf(commit)].data?.summary ?? commit.slice(0, 7), icon: <History size={13} /> }
    }
    if (show.kind === 'search') return { ...tab, name: show.words, detail: commit === 'now' ? undefined : commit.slice(0, 7), icon: <Search size={13} /> }
    const name = nameOf(show.path)
    const isShared = [...paths].some((path) => path !== show.path && nameOf(path) === name)
    const detail = [isShared && (parentOf(show.path) || '/'), commit !== 'now' && commit.slice(0, 7)].filter(Boolean).join(' ')
    return { ...tab, name, detail, isChanged: commit === 'now' && changed.has(show.path) }
  })
}
