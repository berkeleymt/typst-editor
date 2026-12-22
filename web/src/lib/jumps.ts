import { type EditorState, Facet, type Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'

type Jump = { path: string; offset: number }

const MOST = 100

export const jumpsOf = Facet.define<Jumps, Jumps | undefined>({ combine: ([jumps]) => jumps })

/** Where the cursor was before each jump, across files, as in vim's jump list. */
export class Jumps {
  private list: Jump[] = []
  /** The place gone back to; the end of the list when at none of them. */
  private index = 0
  private path = ''
  private view: EditorView | undefined
  /** The place in another file that is being opened. */
  private next: Jump | null = null
  private files = { has: (_path: string) => false, open: (_path: string) => {} }

  /** Which files there are, and how to open one. */
  update(files: { has: (path: string) => boolean; open: (path: string) => void }) {
    this.files = files
  }

  /** Where the cursor starts in a new editor for `path`. */
  startIn(path: string, length: number) {
    // The file being left can get an editor once more, when the source was hidden.
    if (this.next?.path !== path) return 0
    const { offset } = this.next
    this.next = null
    return Math.min(offset, length)
  }

  /** `view` is where jumps are made from now on. */
  follow(view: EditorView, path: string) {
    this.view = view
    this.path = path
  }

  /** Remembers a place in the open file as one to go back to. */
  add(state: EditorState, offset: number) {
    const lineOf = (offset: number) => state.doc.lineAt(Math.min(offset, state.doc.length)).number
    // Each line is there once, where it was last.
    this.put(offset, (old) => lineOf(old) === lineOf(offset))
  }

  private put(offset: number, replaces: (old: number) => boolean) {
    this.list = this.list.filter((jump) => jump.path !== this.path || !replaces(jump.offset))
    this.list.push({ path: this.path, offset })
    this.list = this.list.slice(-MOST)
    this.index = this.list.length
  }

  /** `path` is about to be shown instead of the open file. */
  leaveFor(path: string | undefined) {
    if (this.next && this.next.path === path) return
    this.next = null
    if (this.view && path !== this.path) this.add(this.view.state, this.view.state.selection.main.head)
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
    // Files can be deleted.
    while (this.list[to] && this.list[to].path !== this.path && !this.files.has(this.list[to].path)) to += Math.sign(by)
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

  /** Files have new names. */
  moved(now: (path: string) => string) {
    this.path = now(this.path)
    this.list = this.list.map((jump) => ({ ...jump, path: now(jump.path) }))
  }

  readonly extension: Extension = [
    jumpsOf.of(this),
    EditorView.updateListener.of(({ view, docChanged, changes }) => {
      if (!docChanged || view !== this.view) return
      this.list = this.list.map((jump) => (jump.path === this.path ? { ...jump, offset: changes.mapPos(Math.min(jump.offset, changes.length)) } : jump))
    }),
  ]
}
