import { type EditorState, Facet, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

/** `path` can also be the key of a tab that shows several files. */
type Jump = { path: string; offset: number }
/** `version` is the commit whose files these are, if they aren't the current ones. `shown` is the one on screen. */
type Files = { version?: string; shown?: string; has: (path: string) => boolean; open: (path: string) => void }

const MOST = 100

export const jumpsOf = Facet.define<Jumps, Jumps | undefined>({ combine: ([jumps]) => jumps })

/** Where the cursor was before each jump, across files, as in vim's jump list. */
export class Jumps {
  private list: Jump[] = []
  /** The place gone back to; the end of the list when at none of them. */
  private index = 0
  private path = ''
  private isTab = false
  private view: EditorView | undefined
  /** The place in another file that is being opened. */
  private next: Jump | null = null
  private files: Files = { has: () => false, open: () => {} }
  /** The lists of the versions not shown now, and where the cursor was in each. */
  private others = new Map<string | undefined, { list: Jump[]; index: number; left?: Jump }>()

  /** Which files there are, and how to open one. Each version has jumps of its own. Comes before `follow` when both change. */
  update(files: Files) {
    if (files.version !== this.files.version) {
      const left = this.view && { path: this.path, offset: this.view.state.selection.main.head }
      this.others.set(this.files.version, { list: this.list, index: this.index, left })
      const back = this.others.get(files.version)
      this.others.delete(files.version)
      this.list = back?.list ?? []
      this.index = back?.index ?? 0
      this.next = null
      // Coming back to another file than the one left is a jump too.
      if (back?.left && back.left.path !== files.shown) this.push(back.left, (old) => old === back.left?.offset)
    }
    this.files = files
  }

  /** Where the cursor starts in a new editor for `path`, if a jump opened it. */
  startIn(path: string, length: number) {
    // The file being left can get an editor once more, when the source was hidden.
    if (this.next?.path !== path) return undefined
    const { offset } = this.next
    this.next = null
    return Math.min(offset, length)
  }

  /** `view` is where jumps are made from now on. With `isTab` it goes back by itself to how it was left. Says whether a jump opened it. */
  follow(view: EditorView, path: string, isTab = false) {
    const isJump = isTab && this.next?.path === path
    if (isJump) this.next = null
    this.view = view
    this.path = path
    this.isTab = isTab
    return isJump
  }

  /** Remembers a place in the open file as one to go back to. */
  add(state: EditorState, offset: number) {
    const lineOf = (offset: number) => state.doc.lineAt(Math.min(offset, state.doc.length)).number
    // Each line is there once, where it was last.
    this.put(offset, (old) => lineOf(old) === lineOf(offset))
  }

  private put(offset: number, replaces: (old: number) => boolean) {
    this.push({ path: this.path, offset }, replaces)
  }

  private push(place: Jump, replaces: (old: number) => boolean) {
    this.list = this.list.filter((jump) => jump.path !== place.path || !replaces(jump.offset))
    this.list.push(place)
    this.list = this.list.slice(-MOST)
    this.index = this.list.length
  }

  /** `path` is about to be shown instead of the open file. */
  leaveFor(path: string | undefined) {
    if (this.next && this.next.path === path) return
    this.next = null
    if (!this.view || path === this.path) return
    const { head } = this.view.state.selection.main
    // Its files can be others when it comes back, so only how it was left is a place to go to.
    if (this.isTab) this.put(head, () => true)
    else this.add(this.view.state, head)
  }

  /** Goes `by` places forward, or back when negative. Gives the offset when that is in the open file, and otherwise opens the other one. */
  walk(state: EditorState, by: number): number | undefined {
    if (by < 0 && this.index === this.list.length) {
      // The place to go back to can be on this same line.
      const { head } = state.selection.main
      this.put(head, (old) => old === head)
      this.index--
    }
    const jump = this.step(by)
    if (jump?.path === this.path) return Math.min(jump.offset, state.doc.length)
    if (jump) this.open(jump)
  }

  /** The same for keys that also work without vim's, or with something else in the editor's place, like an image. */
  go(by: number) {
    const { view } = this
    if (!view?.dom.isConnected) {
      const jump = this.step(by)
      if (jump) this.open(jump)
      return
    }
    const anchor = this.walk(view.state, by)
    if (anchor === undefined) return
    view.dispatch({ selection: { anchor }, effects: EditorView.scrollIntoView(anchor, { y: 'center' }), userEvent: 'select' })
    view.focus()
  }

  private step(by: number): Jump | undefined {
    let to = this.index + by
    const shown = this.view?.dom.isConnected ? this.path : undefined
    // Files can be deleted.
    while (this.list[to] && this.list[to].path !== shown && !this.files.has(this.list[to].path)) to += Math.sign(by)
    if (this.list[to]) this.index = to
    return this.list[to]
  }

  private open(jump: Jump) {
    this.next = jump
    this.files.open(jump.path)
  }

  /** The last place jumped from in the open file. */
  last(state: EditorState) {
    const jump = this.list.slice(0, this.index).findLast((jump) => jump.path === this.path)
    return jump && Math.min(jump.offset, state.doc.length)
  }

  /** Files have new names, except in old versions. */
  moved(now: (path: string) => string) {
    const renamed = (list: Jump[]) => list.map((jump) => ({ ...jump, path: now(jump.path) }))
    const current = this.others.get(undefined)
    if (current) {
      current.list = renamed(current.list)
      if (current.left) current.left = { ...current.left, path: now(current.left.path) }
    }
    if (this.files.version !== undefined) return
    this.path = now(this.path)
    this.list = renamed(this.list)
  }

  readonly extension: Extension = [
    jumpsOf.of(this),
    EditorView.updateListener.of(({ view, docChanged, changes }) => {
      if (!docChanged || view !== this.view) return
      this.list = this.list.map((jump) => (jump.path === this.path ? { ...jump, offset: changes.mapPos(Math.min(jump.offset, changes.length)) } : jump))
    }),
  ]
}
