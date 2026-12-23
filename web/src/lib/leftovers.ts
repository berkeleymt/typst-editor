import { Emitter } from './emitter'

/** Why edits couldn't be sent. */
export type LeftoverReason = 'deleted' | 'discarded' | 'read-only' | 'no-access' | 'someone-else'

/** Text with edits that can't be sent any more, for the person to copy. Only this browser tab has it. */
export type Leftover = {
  /** The document it was in. */
  id: string
  workspace: string
  path: string
  /** The whole file as this tab last had it. */
  text: string
  reason: LeftoverReason
}

/** Someone without access may have come by an address in another capitalization, and the server won't say which is right. */
const isSameWorkspace = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** What couldn't be sent, until the person dismisses it. */
class Leftovers extends Emitter {
  /** A new array with every change. */
  all: readonly Leftover[] = []

  add(leftover: Leftover) {
    this.all = [...this.all.filter((other) => other.id !== leftover.id), leftover]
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

  of = (workspace: string) => this.all.filter((leftover) => isSameWorkspace(leftover.workspace, workspace))
}

export const leftovers = new Leftovers()
