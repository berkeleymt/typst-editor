import { type Address, isSameAddress, locatedAt } from './address'
import { Emitter } from './emitter'
import type { Locate } from './file-ids'
import type { View } from './view'

/** `id` is its own for as long as it is open, so that two tabs can show the same. */
export type Tab = { id: string; address: Address; view: View }

/** Where an editor starts, and what it tells how it is left. */
export type SavedView = {
  tab: string
  view: () => View
  /** `read` gives null while there is nothing to save yet. Call what is returned just before the editor goes. */
  follow: (read: () => View | null) => () => void
}

/** Works on pages without https too, unlike `crypto.randomUUID`. */
const newId = () => Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) => part.toString(36)).join('')
const opened = (address: Address, id = newId()): Tab => ({ id, address, view: { kind: 'new' } })

/** Every open tab, and which one is showing. */
export type Tabs = {
  kept: Tab[]
  /** The one that whatever is opened next takes the place of. It comes after the others. */
  passing: Tab | null
  /** Null when nothing is open. */
  active: string | null
}

const storageKey = (workspace: string) => `typst-editor:tab-list:${workspace}`

/** The same tabs, each as `change` gives it; one it gives null for is closed. */
const eachTab = ({ kept, passing }: Pick<Tabs, 'kept' | 'passing'>, change: (tab: Tab) => Tab | null) => ({
  kept: kept.flatMap((tab) => change(tab) ?? []),
  passing: passing && change(passing),
})

/** Tabs saved before they had ids get one. */
function stored(workspace: string): Tabs {
  const { kept = [], passing = null, active = null }: Partial<Tabs> = JSON.parse(sessionStorage.getItem(storageKey(workspace)) ?? '{}')
  return { ...eachTab({ kept, passing }, (tab) => ({ ...tab, id: tab.id ?? newId() })), active }
}

export const allTabs = ({ kept, passing }: Pick<Tabs, 'kept' | 'passing'>) => (passing ? [...kept, passing] : kept)
export const activeTab = (tabs: Tabs) => allTabs(tabs).find(({ id }) => id === tabs.active) ?? null
export const isSameTab = (a: Tab | null, b: Tab | null) => a?.id === b?.id && isSameAddress(a?.address ?? null, b?.address ?? null)

/** The same tabs, each file with the name it has now. */
export function locatedTabs(tabs: Tabs, locate: Locate): Tabs {
  const located = (tab: Tab) => {
    const address = locatedAt(tab.address, locate)
    return address === tab.address ? tab : { ...tab, address }
  }
  const [before, after] = [allTabs(tabs), allTabs(eachTab(tabs, located))]
  if (after.every((tab, i) => tab === before[i])) return tabs
  // The tab of a file that is gone, whose name is another one's now, goes if that one has a tab.
  const successorOf = (tab: Tab) => {
    const [was, is] = [before, after].map((all) => all.find(({ id }) => id === tab.id)!.address)
    if (isSameAddress(was, is)) return undefined
    return after.find((other, i) => other.id !== tab.id && isSameAddress(other.address, is) && isSameAddress(before[i].address, is))
  }
  const active = after.find(({ id }) => id === tabs.active)
  return { ...eachTab(tabs, (tab) => (successorOf(tab) ? null : located(tab))), active: (active && successorOf(active)?.id) ?? tabs.active }
}

/** The tabs of one workspace, which decide what is shown. Kept for this browser tab, so that they are still there after a reload. */
export class TabList extends Emitter {
  private tabs: Tabs
  private readonly workspace: string
  /** The tab whose editor is on screen, and how it is now. */
  private shown: { id: string; read: () => View | null } | null = null

  constructor(workspace: string) {
    super()
    this.workspace = workspace
    this.tabs = stored(workspace)
  }

  get = () => this.tabs

  private set(tabs: Tabs) {
    if (tabs === this.tabs) return
    this.tabs = tabs
    sessionStorage.setItem(storageKey(this.workspace), JSON.stringify(tabs))
    this.emit()
  }

  get active() {
    return activeTab(this.tabs)
  }

  private byId(id: string | undefined) {
    return allTabs(this.tabs).find((tab) => tab.id === id)
  }

  /** The tab that shows `address`: the active one if that does. */
  find(address: Address): Tab | null {
    const { active } = this
    if (active && isSameAddress(active.address, address)) return active
    return allTabs(this.tabs).find((tab) => isSameAddress(tab.address, address)) ?? null
  }

  select(id: string | null) {
    if (id !== this.tabs.active) this.set({ ...this.tabs, active: id })
    return this.active
  }

  /** Shows it in its tab, or in the passing one's place if it has none. */
  open(address: Address, id?: string) {
    const found = this.find(address)
    if (found) return this.select(found.id)
    const passing = opened(address, id)
    this.set({ ...this.tabs, passing, active: passing.id })
    return passing
  }

  /** Has a tab for it that stays, without showing it. */
  hold(address: Address) {
    const found = this.find(address)
    if (found) this.keep(found.id)
    else this.set({ ...this.tabs, kept: [...this.tabs.kept, opened(address)] })
  }

  /** Shows it in one more tab. The active tab's twin starts where that one is, and is beside it. */
  openAnother(address: Address) {
    this.save()
    const { active } = this
    const isTwin = !!active && isSameAddress(active.address, address)
    if (isTwin) this.keep(active.id)
    const tab = isTwin ? { ...opened(address), view: active.view } : opened(address)
    const { kept } = this.tabs
    const at = isTwin ? kept.findIndex(({ id }) => id === active.id) + 1 : kept.length
    this.set({ ...this.tabs, kept: kept.toSpliced(at, 0, tab), active: tab.id })
    return tab
  }

  /** Shows what a step of the browser's history was about, or a link. `id` is the tab it was in, if it is one of ours. */
  visit(id: string | undefined, address: Address | null) {
    const found = this.byId(id)
    if (found) return this.select(found.id)
    return address ? this.open(address, id) : this.select(null)
  }

  /** The same for what the page was opened at. If that needs a new tab, it is one that stays, and the passing one is left alone. */
  arrive(id: string | undefined, address: Address) {
    if (this.byId(id) || this.find(address)) return void this.visit(id, address)
    const tab = opened(address, id)
    this.set({ ...this.tabs, kept: [...this.tabs.kept, tab], active: tab.id })
  }

  /** Lets it stay. */
  keep(id: string) {
    const { kept, passing } = this.tabs
    if (passing?.id === id) this.set({ ...this.tabs, kept: [...kept, passing], passing: null })
  }

  /** What is shown once these are closed: the active tab or the first one left after it, or else the last one left. */
  without(ids: string[]): Tab | null {
    const { active } = this
    if (!active) return null
    const all = allTabs(this.tabs)
    const stays = ({ id }: Tab) => !ids.includes(id)
    return all.slice(all.indexOf(active)).find(stays) ?? all.findLast(stays) ?? null
  }

  close(ids: string[]) {
    const next = this.without(ids)
    this.set({ ...eachTab(this.tabs, (tab) => (ids.includes(tab.id) ? null : tab)), active: next?.id ?? null })
    return next
  }

  /** How a tab was left. */
  savedView(id: string): SavedView {
    return {
      tab: id,
      view: () => this.byId(id)?.view ?? { kind: 'new' },
      follow: (read) => {
        const shown = { id, read }
        this.shown = shown
        window.addEventListener('pagehide', this.save)
        return () => {
          if (this.shown !== shown) return
          this.save()
          this.shown = null
          window.removeEventListener('pagehide', this.save)
        }
      },
    }
  }

  private save = () => {
    const view = this.shown?.read()
    if (!this.shown || !view) return
    const { id } = this.shown
    this.set({ ...this.tabs, ...eachTab(this.tabs, (tab) => (tab.id === id ? { ...tab, view } : tab)) })
  }

  /** Keeps the names that the files have now, for after a reload. */
  locate(locate: Locate) {
    this.set(locatedTabs(this.tabs, locate))
  }
}
