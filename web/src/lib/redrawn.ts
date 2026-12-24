/** Which changes to a multibuffer someone typed here, and which only show what its files have. */
import { Annotation, StateEffect, type Transaction } from '@codemirror/state'

import type { Edit } from './buffer-edit'

/** What was typed, as edits to each file's text, from its end to its start. */
export type Typed = { path: string; edits: Edit[] }
export const typed = StateEffect.define<Typed[]>()

export const isRedrawn = Annotation.define<boolean>()

/** Lines that are emptied to type in their place, not removed. */
export const isChangingLines = Annotation.define<boolean>()
/** Shows what is in the files, and not what was just typed here. */
export const isOnlyRedrawn = (tr: Transaction) => !!tr.annotation(isRedrawn) && !tr.effects.some((effect) => effect.is(typed))
