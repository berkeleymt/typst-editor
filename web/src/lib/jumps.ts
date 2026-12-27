import { type EditorState, Facet, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

import { closestPlace } from './buffer-edit'
import { sectionsIn } from './multibuffer'

/** `file` is an id, a path in a commit, or the key of a tab that shows several files. `tab` is the id of the one it was in, which may be closed by now. */
type Jump = { file: string; offset: number; tab?: string }
/**
 * `version` is the commit whose files these are, if they aren't the current ones. `shown` is the one on screen, in the tab with the id `tab`.
 * `keyOf` gives a file's id for its path, once it has one.
 * `open` uses that tab if it is still open, and gives the id of the one that it used.
 */
type Files = { version?: string; shown?: string; tab?: string; keyOf: (file: string) => string; has: (file: string) => boolean; isOpen: (tab: string | undefined) => boolean; open: (file: string, tab: string | undefined) => string | undefined }

/** `index` is the place gone back to; the end of the list when at none of them. `left` is where the cursor was when the version was last left. */
type List = { jumps: Jump[]; index: number; left?: Jump }

const MOST = 100

export const jumpsOf = Facet.define<Jumps, Jumps | undefined>({ combine: ([jumps]) => jumps })

/** Where the cursor was before each jump, across files, as in vim's jump list. */
export class Jumps {
  /** Each version has jumps of its own, also the ones not shown now. */
  private lists = new Map<string | undefined, List>()
  /** Those of the version shown now. */
  private list = this.listOf(undefined)
  private file = ''
  private tab: string | undefined
  private isTab = false
  /** Whether the places in the open file are ready for its next editor. */
  private areKept = false
  private view: EditorView | undefined
  /** The place in another file that is being opened. */
  private next: Jump | null = null
  private files: Files = { keyOf: (file) => file, has: () => false, isOpen: () => false, open: () => undefined }

  private listOf(version: string | undefined): List {
    const list = this.lists.get(version) ?? { jumps: [], index: 0 }
    this.lists.set(version, list)
    return list
  }

  /** Which files there are, and how to open one. Comes before `follow` when both change. */
  update(files: Files) {
    const { version } = this.files
    this.files = files
    if (files.version === version) {
      this.list.jumps = this.list.jumps.map((jump) => ({ ...jump, file: files.keyOf(jump.file) }))
      return
    }
    this.keepPlaces()
    this.list.left = this.view && { file: this.file, tab: this.tab, offset: this.isTab ? this.view.state.selection.main.head : this.offsetIn(this.view.state) }
    this.list = this.listOf(files.version)
    this.next = null
    const { left } = this.list
    // Coming back to another tab than the one left is a jump too.
    if (left && !this.isIn(left, files.shown, files.tab)) this.push(left, (old) => old === left.offset)
  }

  /** The jump that is opening `file` in `tab`, if one is. It is over once asked for. */
  private arriving(file: string, tab: string | undefined) {
    // The file being left can get an editor once more, when the source was hidden.
    if (this.next?.file !== file || this.next.tab !== tab) return undefined
    const jump = this.next
    this.next = null
    return jump
  }

  /** Where the cursor starts in a new editor for `file` in `tab`, if a jump opened it. */
  startIn(file: string, tab: string | undefined, length: number) {
    const jump = this.arriving(file, tab)
    return jump && Math.min(jump.offset, length)
  }

  /** `view` is where jumps are made from now on. With `isTab` it goes back by itself to how it was left. Says whether a jump opened it. */
  follow(view: EditorView, file: string, tab: string | undefined, isTab = false) {
    const isJump = isTab && !!this.arriving(file, tab)
    this.view = view
    this.file = file
    this.tab = tab
    this.isTab = isTab
    this.areKept = false
    return isJump
  }

  /** Remembers a place in the open file as one to go back to. */
  add(state: EditorState, offset: number) {
    const lineOf = (offset: number) => state.doc.lineAt(Math.min(offset, state.doc.length)).number
    // Each line is there once, where it was last.
    this.put(offset, (old) => lineOf(old) === lineOf(offset))
  }

  private put(offset: number, replaces: (old: number) => boolean) {
    this.push({ file: this.file, tab: this.tab, offset }, replaces)
  }

  private push(place: Jump, replaces: (old: number) => boolean) {
    const kept = this.list.jumps.filter((jump) => !this.isIn(jump, place.file, place.tab) || !replaces(jump.offset))
    this.list.jumps = [...kept, place].slice(-MOST)
    this.list.index = this.list.jumps.length
  }

  /** Two tabs with the same file have places of their own. Those of a closed tab are in whichever has the file. */
  private isIn(jump: Jump, file: string | undefined, tab: string | undefined) {
    return jump.file === file && (jump.tab === tab || !this.files.isOpen(jump.tab))
  }

  /** `file` is about to be shown instead of the open file, in `tab` unless it gets a new one. */
  leaveFor(file: string | undefined, tab: string | undefined) {
    if (this.next && this.next.file === file) return this.keepPlaces()
    this.next = null
    if (!this.view || (file === this.file && tab === this.tab)) return
    const { state } = this.view
    const { head } = state.selection.main
    // Its files can be others when it comes back, so only how it was left is a place to go to.
    if (this.isTab) this.put(head, () => true)
    else {
      if (!this.areKept) this.add(state, head)
      this.keepPlaces()
    }
  }

  /** The places in the open file as ones in its own text, as another editor for it has other changes open. */
  private keepPlaces() {
    if (!this.view || this.isTab || this.areKept) return
    const { state } = this.view
    this.list.jumps = this.list.jumps.map((jump) => (jump.file === this.file ? { ...jump, offset: this.offsetIn(state, jump.offset) } : jump))
    this.areKept = true
  }

  private offsetIn(state: EditorState, pos = state.selection.main.head) {
    return closestPlace(state.field(sectionsIn), pos)?.offset ?? 0
  }

  /** Goes `by` places forward, or back when negative. Gives the offset when that is in the open file, and otherwise opens the other one. */
  walk(state: EditorState, by: number): number | undefined {
    if (by < 0 && this.list.index === this.list.jumps.length) {
      // The place to go back to can be on this same line.
      const { head } = state.selection.main
      this.put(head, (old) => old === head)
      this.list.index--
    }
    const jump = this.step(by)
    if (jump && this.isIn(jump, this.file, this.tab)) return Math.min(jump.offset, state.doc.length)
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
    const { jumps } = this.list
    let to = this.list.index + by
    const shown = this.view?.dom.isConnected ? this.file : undefined
    // Files can be deleted.
    while (jumps[to] && jumps[to].file !== shown && !this.files.has(jumps[to].file)) to += Math.sign(by)
    if (jumps[to]) this.list.index = to
    return jumps[to]
  }

  private open(jump: Jump) {
    this.next = { ...jump }
    const tab = this.files.open(jump.file, jump.tab)
    if (this.next) this.next.tab = tab
  }

  /** The last place jumped from in the open file. */
  last(state: EditorState) {
    const jump = this.list.jumps.slice(0, this.list.index).findLast((jump) => this.isIn(jump, this.file, this.tab))
    return jump && Math.min(jump.offset, state.doc.length)
  }

  readonly extension: Extension = [
    jumpsOf.of(this),
    EditorView.updateListener.of(({ view, docChanged, changes }) => {
      if (!docChanged || view !== this.view) return
      this.list.jumps = this.list.jumps.map((jump) => (jump.file === this.file ? { ...jump, offset: changes.mapPos(Math.min(jump.offset, changes.length)) } : jump))
    }),
  ]
}
