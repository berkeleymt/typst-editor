import { type Address, isSameAddress } from './address'
import type { View } from './view'

export type Tab = { address: Address; view: View }

/** Where an editor starts, and what it tells how it is left. */
export type SavedView = {
  view: () => View
  /** `read` gives null while there is nothing to save yet. Call what is returned just before the editor goes. */
  follow: (read: () => View | null) => () => void
}

const opened = (address: Address): Tab => ({ address, view: { kind: 'new' } })

/** Every open tab, each showing something else. */
export type Tabs = {
  kept: Tab[]
  /** The one that whatever is opened next takes the place of. It comes after the others. */
  passing: Tab | null
}

const storageKey = (workspace: string) => `typst-editor:tab-list:${workspace}`

export const allTabs = ({ kept, passing }: Tabs) => (passing ? [...kept, passing] : kept)

const isAt = (address: Address) => (tab: Tab | null) => !!tab && isSameAddress(tab.address, address)

function keeping(tabs: Tabs, address: Address): Tabs {
  if (tabs.kept.some(isAt(address))) return tabs
  const isPassing = isAt(address)(tabs.passing)
  return { kept: [...tabs.kept, isPassing && tabs.passing ? tabs.passing : opened(address)], passing: isPassing ? null : tabs.passing }
}

/** The tabs of one workspace, kept for this browser tab so that they are still there after a reload. The page's address says which one is showing. */
export class TabList {
  private tabs: Tabs
  private readonly workspace: string
  private listeners = new Set<() => void>()
  /** The tab on screen, and how it is now. */
  private shown: { address: Address; read: () => View | null } | null = null

  /** What the page's address shows on arriving gets a tab that stays. */
  constructor(workspace: string, shown: Address | null) {
    this.workspace = workspace
    this.tabs = JSON.parse(sessionStorage.getItem(storageKey(workspace)) ?? 'null') ?? { kept: [], passing: null }
    if (shown && !allTabs(this.tabs).some(isAt(shown))) this.set(keeping(this.tabs, shown))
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

  /** Has a tab for it, in the passing one's place if it is new. */
  open(address: Address) {
    if (!allTabs(this.tabs).some(isAt(address))) this.set({ ...this.tabs, passing: opened(address) })
  }

  /** Has a tab for it that stays. */
  openToStay(address: Address) {
    this.set(keeping(this.tabs, address))
  }

  /** Lets its tab stay, if it has one. */
  keep(address: Address) {
    if (isAt(address)(this.tabs.passing)) this.set(keeping(this.tabs, address))
  }

  /** Answers with what takes its place on screen. */
  close(address: Address): Address | null {
    const before = allTabs(this.tabs)
    const index = before.findIndex(isAt(address))
    const left = before.filter((_, i) => i !== index)
    const { kept, passing } = this.tabs
    this.set({ kept: kept.filter((tab) => left.includes(tab)), passing: passing && left.includes(passing) ? passing : null })
    return left[Math.min(Math.max(index, 0), left.length - 1)]?.address ?? null
  }

  /** How the tab for `address` was left. */
  savedView(address: Address): SavedView {
    return {
      view: () => allTabs(this.tabs).find(isAt(address))?.view ?? { kind: 'new' },
      follow: (read) => {
        const shown = { address, read }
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
    const isShown = isAt(this.shown.address)
    const saved = (tab: Tab) => (isShown(tab) ? { ...tab, view } : tab)
    const { kept, passing } = this.tabs
    this.set({ kept: kept.map(saved), passing: passing && saved(passing) })
  }

  /** Files have new names: `now` gives each its new one. All at once, so that two can swap theirs. */
  moved(now: (path: string) => string) {
    // The editor may go before it hears of the new name.
    this.save()
    if (this.shown) this.shown.address = movedAddress(this.shown.address, now)
    const before = allTabs(this.tabs)
    const after = new Map(before.map((tab) => [tab, movedTab(tab, now)]))
    const arrived = [...after].flatMap(([tab, next]) => (tab === next ? [] : [next]))
    if (arrived.length === 0) return
    // A file that moves to where another one was open takes over from it.
    const stays = (tab: Tab) => after.get(tab) !== tab || !arrived.some(isAt(tab.address))
    const { kept, passing } = this.tabs
    this.set({ kept: kept.filter(stays).map((tab) => after.get(tab)!), passing: passing && stays(passing) ? after.get(passing)! : null })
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
