import { type Address, isSameAddress, locatedAt } from './address'
import { Emitter } from './emitter'
import type { Locate } from './file-ids'
import type { View } from './view'

/**
 * `id` is its own for as long as it is open, so that two tabs can show the same.
 * Whatever is opened next takes the place of the passing one.
 */
export type Tab = { id: string; address: Address; view: View; isPassing: boolean }

/** Where an editor starts, and what it tells how it is left. */
export type SavedView = {
  tab: string
  view: () => View
  /** `read` gives null while there is nothing to save yet. Call what is returned just before the editor goes. */
  follow: (read: () => View | null) => () => void
}

/** Works on pages without https too, unlike `crypto.randomUUID`. */
const newId = () => Array.from(crypto.getRandomValues(new Uint32Array(2)), (part) => part.toString(36)).join('')
const opened = (address: Address, id = newId()): Tab => ({ id, address, view: { kind: 'new' }, isPassing: false })

/** Every open tab, and which one is showing. */
export type Tabs = {
  /** At most one is passing, and it comes after the others. */
  all: Tab[]
  /** Null when nothing is open. */
  active: string | null
}

const storageKey = (workspace: string) => `typst-editor:tab-list:${workspace}`

type StoredTab = Omit<Tab, 'id' | 'isPassing'> & Partial<Tab>
/** Until December 2026 the passing tab was stored apart from the others, which were `kept`. */
type StoredTabs = Partial<{ all: StoredTab[]; kept: StoredTab[]; passing: StoredTab | null; active: string | null }>

/** Tabs saved before they had ids get one. */
function stored(workspace: string): Tabs {
  const { kept = [], passing, active = null, ...saved }: StoredTabs = JSON.parse(sessionStorage.getItem(storageKey(workspace)) ?? '{}')
  const all = saved.all ?? (passing ? [...kept, { ...passing, isPassing: true }] : kept)
  return { all: all.map((tab) => ({ ...tab, id: tab.id ?? newId(), isPassing: tab.isPassing ?? false })), active }
}

const staying = (all: Tab[]) => all.filter(({ isPassing }) => !isPassing)
export const activeTab = (tabs: Tabs) => tabs.all.find(({ id }) => id === tabs.active) ?? null
export const isSameTab = (a: Tab | null, b: Tab | null) => a?.id === b?.id && isSameAddress(a?.address ?? null, b?.address ?? null)

/** The same tabs, each file with the name it has now. */
export function locatedTabs(tabs: Tabs, locate: Locate): Tabs {
  const located = (tab: Tab) => {
    const address = locatedAt(tab.address, locate)
    return address === tab.address ? tab : { ...tab, address }
  }
  const before = tabs.all
  const after = before.map(located)
  if (after.every((tab, i) => tab === before[i])) return tabs
  // The tab of a file that is gone, whose name is another one's now, goes if that one has a tab.
  const successorOf = (tab: Tab) => {
    const [was, is] = [before, after].map((all) => all.find(({ id }) => id === tab.id)!.address)
    if (isSameAddress(was, is)) return undefined
    return after.find((other, i) => other.id !== tab.id && isSameAddress(other.address, is) && isSameAddress(before[i].address, is))
  }
  const active = after.find(({ id }) => id === tabs.active)
  return { all: after.filter((tab) => !successorOf(tab)), active: (active && successorOf(active)?.id) ?? tabs.active }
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
    return this.tabs.all.find((tab) => tab.id === id)
  }

  /** The tab that shows `address`: the active one if that does. */
  find(address: Address): Tab | null {
    const { active } = this
    if (active && isSameAddress(active.address, address)) return active
    return this.tabs.all.find((tab) => isSameAddress(tab.address, address)) ?? null
  }

  select(id: string | null) {
    if (id !== this.tabs.active) this.set({ ...this.tabs, active: id })
    return this.active
  }

  /** Shows it in its tab, or in the passing one's place if it has none. */
  open(address: Address, id?: string) {
    const found = this.find(address)
    if (found) return this.select(found.id)
    const passing = { ...opened(address, id), isPassing: true }
    this.set({ all: [...staying(this.tabs.all), passing], active: passing.id })
    return passing
  }

  /** Puts one that stays after the others that do, or at `at`. */
  private add(tab: Tab, active: string | null, at = staying(this.tabs.all).length) {
    this.set({ all: this.tabs.all.toSpliced(at, 0, tab), active })
  }

  /** Has a tab for it that stays, without showing it. */
  hold(address: Address) {
    const found = this.find(address)
    if (found) this.keep(found.id)
    else this.add(opened(address), this.tabs.active)
  }

  /** Shows it in one more tab. The active tab's twin starts where that one is, and is beside it. */
  openAnother(address: Address) {
    this.save()
    const { active } = this
    const isTwin = !!active && isSameAddress(active.address, address)
    if (isTwin) this.keep(active.id)
    const tab = isTwin ? { ...opened(address), view: active.view } : opened(address)
    this.add(tab, tab.id, isTwin ? this.tabs.all.findIndex(({ id }) => id === active.id) + 1 : undefined)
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
    this.add(tab, tab.id)
  }

  /** Lets it stay. */
  keep(id: string) {
    if (this.byId(id)?.isPassing) this.change(id, { isPassing: false })
  }

  private change(id: string, to: Partial<Tab>) {
    this.set({ ...this.tabs, all: this.tabs.all.map((tab) => (tab.id === id ? { ...tab, ...to } : tab)) })
  }

  /** What is shown once these are closed: the active tab or the first one left after it, or else the last one left. */
  without(ids: string[]): Tab | null {
    const { active } = this
    if (!active) return null
    const { all } = this.tabs
    const stays = ({ id }: Tab) => !ids.includes(id)
    return all.slice(all.indexOf(active)).find(stays) ?? all.findLast(stays) ?? null
  }

  close(ids: string[]) {
    const next = this.without(ids)
    this.set({ all: this.tabs.all.filter(({ id }) => !ids.includes(id)), active: next?.id ?? null })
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
    this.change(this.shown.id, { view })
  }

  /** Keeps the names that the files have now, for after a reload. */
  locate(locate: Locate) {
    this.set(locatedTabs(this.tabs, locate))
  }
}
