import { type Address, isSameAddress } from './address'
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

/** Tabs saved before they had ids get one. */
function stored(workspace: string): Tabs {
  const { kept = [], passing = null, active = null }: Partial<Tabs> = JSON.parse(sessionStorage.getItem(storageKey(workspace)) ?? '{}')
  return { kept: kept.map((tab) => ({ ...tab, id: tab.id ?? newId() })), passing: passing && { ...passing, id: passing.id ?? newId() }, active }
}

export const allTabs = ({ kept, passing }: Pick<Tabs, 'kept' | 'passing'>) => (passing ? [...kept, passing] : kept)
export const activeTab = (tabs: Tabs) => allTabs(tabs).find(({ id }) => id === tabs.active) ?? null
/** Also false for a tab whose file has a new name since. */
export const isSameTab = (a: Tab | null, b: Tab | null) => a?.id === b?.id && isSameAddress(a?.address ?? null, b?.address ?? null)

/** The tabs of one workspace, which decide what is shown. Kept for this browser tab, so that they are still there after a reload. */
export class TabList {
  private tabs: Tabs
  private readonly workspace: string
  private listeners = new Set<() => void>()
  /** The tab whose editor is on screen, and how it is now. */
  private shown: { id: string; read: () => View | null } | null = null

  constructor(workspace: string) {
    this.workspace = workspace
    this.tabs = stored(workspace)
  }

  get = () => this.tabs
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  private set(tabs: Tabs) {
    if (tabs === this.tabs) return
    this.tabs = tabs
    sessionStorage.setItem(storageKey(this.workspace), JSON.stringify(tabs))
    this.listeners.forEach((listener) => listener())
  }

  get active() {
    return activeTab(this.tabs)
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
    if (id !== undefined && allTabs(this.tabs).some((tab) => tab.id === id)) return this.select(id)
    return address ? this.open(address, id) : this.select(null)
  }

  /** The same for what the page was opened at. If that needs a new tab, it is one that stays, and the passing one is left alone. */
  arrive(id: string | undefined, address: Address) {
    if (allTabs(this.tabs).some((tab) => tab.id === id) || this.find(address)) return void this.visit(id, address)
    const tab = opened(address, id)
    this.set({ ...this.tabs, kept: [...this.tabs.kept, tab], active: tab.id })
  }

  /** Lets it stay. */
  keep(id: string) {
    const { kept, passing } = this.tabs
    if (passing?.id === id) this.set({ ...this.tabs, kept: [...kept, passing], passing: null })
  }

  /** What is shown once these are closed. */
  without(ids: string[]): Tab | null {
    const before = allTabs(this.tabs)
    const left = before.filter(({ id }) => !ids.includes(id))
    const { active } = this
    if (!active || !ids.includes(active.id)) return active
    const index = before.slice(0, before.indexOf(active)).filter((tab) => left.includes(tab)).length
    return left[Math.min(index, left.length - 1)] ?? null
  }

  close(ids: string[]) {
    const next = this.without(ids)
    const { kept, passing } = this.tabs
    this.set({ kept: kept.filter(({ id }) => !ids.includes(id)), passing: passing && ids.includes(passing.id) ? null : passing, active: next?.id ?? null })
    return next
  }

  /** How a tab was left. */
  savedView(id: string): SavedView {
    return {
      tab: id,
      view: () => allTabs(this.tabs).find((tab) => tab.id === id)?.view ?? { kind: 'new' },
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
    const saved = (tab: Tab) => (tab.id === id ? { ...tab, view } : tab)
    const { kept, passing } = this.tabs
    this.set({ ...this.tabs, kept: kept.map(saved), passing: passing && saved(passing) })
  }

  /** Files have new names: `now` gives each its new one. All at once, so that two can swap theirs. */
  moved(now: (path: string) => string) {
    // The editor may go before it hears of the new name.
    this.save()
    const before = allTabs(this.tabs)
    const after = new Map(before.map((tab) => [tab, movedTab(tab, now)]))
    const arrived = [...after].flatMap(([tab, next]) => (tab === next ? [] : [next]))
    if (arrived.length === 0) return
    // A file that moves to where another one was open takes over from it.
    const successorOf = (tab: Tab) => (after.get(tab) === tab ? arrived.find(({ address }) => isSameAddress(address, tab.address)) : undefined)
    const stays = (tab: Tab) => !successorOf(tab)
    const { kept, passing } = this.tabs
    const { active } = this
    this.set({
      kept: kept.filter(stays).map((tab) => after.get(tab)!),
      passing: passing && stays(passing) ? after.get(passing)! : null,
      active: active && (successorOf(active) ?? active).id,
    })
  }
}

/** Finished commits keep the names they have. */
function movedTab(tab: Tab, now: (path: string) => string): Tab {
  const address = movedAddress(tab.address, now)
  return address === tab.address ? tab : { ...tab, address }
}

export function movedAddress(address: Address, now: (path: string) => string): Address {
  const { commit, show } = address
  if (commit !== 'now' || show.kind !== 'file' || now(show.path) === show.path) return address
  return { commit, show: { ...show, path: now(show.path) } }
}
