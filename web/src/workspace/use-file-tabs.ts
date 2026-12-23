import { useEffect, useState } from 'react'

import { movedPath } from '../lib/tree'

type Tabs = {
  paths: string[]
  /** The one tab that the next file you look at takes over. */
  passing: string | null
  /** The file the address had last time. */
  shown: string | undefined
}

function withFile(tabs: Tabs, path: string): Tabs {
  if (tabs.paths.includes(path)) return tabs
  const { paths, passing } = tabs
  const isReplacing = passing !== null && paths.includes(passing)
  return { ...tabs, paths: isReplacing ? paths.map((p) => (p === passing ? path : p)) : [...paths, path], passing: path }
}

// Kept for this browser tab, so that they are still there after a reload.
const storageKey = (workspace: string) => `typst-editor:tabs:${workspace}`
const none: Tabs = { paths: [], passing: null, shown: undefined }
const remembered = (workspace: string): Tabs => JSON.parse(sessionStorage.getItem(storageKey(workspace)) ?? 'null') ?? none

/** The open files. The address says which one is showing; `show` changes it. */
export function useFileTabs(workspace: string, file: string | undefined, show: (path: string | undefined, isRenamed?: boolean) => void) {
  const [tabs, setTabs] = useState<Tabs>(() => {
    const before = remembered(workspace)
    if (!file) return { ...before, shown: undefined }
    // A file opened by its address stays.
    return before.paths.includes(file) ? { ...before, shown: file } : { paths: [...before.paths, file], passing: before.passing, shown: file }
  })
  if (tabs.shown !== file) setTabs({ ...(file ? withFile(tabs, file) : tabs), shown: file })
  useEffect(() => sessionStorage.setItem(storageKey(workspace), JSON.stringify(tabs)), [workspace, tabs])

  return {
    paths: tabs.paths,
    passing: tabs.passing,
    keep: (path: string) => setTabs((old) => (old.passing === path ? { ...old, passing: null } : old)),
    /** Adds a tab that stays, without showing it. */
    add: (path: string) => setTabs((old) => (old.paths.includes(path) ? old : { ...old, paths: [...old.paths, path] })),
    /** Opens a file in a tab that stays. */
    openToStay(path: string) {
      setTabs((old) => ({ ...withFile(old, path), passing: old.passing === path ? null : old.passing }))
      show(path)
    },
    /** Closes a tab; `go` shows the next one if it was the open file's. */
    close(path: string, go: (next: string | undefined) => void = show) {
      const left = tabs.paths.filter((p) => p !== path)
      setTabs({ ...tabs, paths: left })
      if (path === file) go(left[Math.min(tabs.paths.indexOf(path), left.length - 1)])
    },
    /** A file, or every file in a folder, has a new name. */
    moved(from: string, to: string) {
      const now = (path: string) => movedPath(path, from, to)
      setTabs((old) => ({ ...old, paths: [...new Set(old.paths.map(now))], passing: old.passing && now(old.passing) }))
      if (file && now(file) !== file) show(now(file), true)
    },
  }
}
