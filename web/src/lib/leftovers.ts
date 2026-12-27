import { Emitter } from './emitter'

/** Why edits couldn't be sent. */
export type LeftoverReason = 'deleted' | 'discarded' | 'read-only' | 'no-access' | 'someone-else'

/** Text with edits that can't be sent any more, for the person to copy. Only this browser tab has it. */
export type Leftover = {
  id: number
  /** The document it was in. The same one can leave several, as when someone loses access twice. */
  document: string
  workspace: string
  path: string
  /** The whole file as this tab last had it. */
  text: string
  reason: LeftoverReason
}

/** Someone without access may have come by an address in another capitalization, and the server won't say which is right. */
export const isSameWorkspace = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** What couldn't be sent, until the person dismisses it. */
class Leftovers extends Emitter {
  /** A new array with every change. */
  all: readonly Leftover[] = []

  private count = 0

  add(leftover: Omit<Leftover, 'id'>) {
    this.all = [...this.all, { ...leftover, id: ++this.count }]
    this.emit()
  }

  dismiss(leftover: Leftover) {
    this.all = this.all.filter((other) => other !== leftover)
    this.emit()
  }

  clear() {
    this.all = []
    this.emit()
  }

  isFrom = (document: string) => this.all.some((leftover) => leftover.document === document)

  of = (workspace: string) => this.all.filter((leftover) => isSameWorkspace(leftover.workspace, workspace))
}

export const leftovers = new Leftovers()
