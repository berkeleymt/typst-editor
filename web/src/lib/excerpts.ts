/** Which parts of a text are shown. */
import * as Y from 'yjs'

import type { BufferFile, FrozenText, LiveText } from './diff-buffer'

/** Its ends stay at the same characters whatever is typed around it. */
export type LiveRange = { from: Y.RelativePosition; to: Y.RelativePosition }
export type FrozenRange = { from: number; to: number }
/** All of a text, or at least one part of it. Each is shown as whole lines. */
export type Excerpts<R extends LiveRange | FrozenRange> = 'all' | readonly [R, ...R[]]
export type Shown<T extends LiveText | FrozenText> = T extends LiveText ? T & { excerpts: Excerpts<LiveRange> } : T & { excerpts: Excerpts<FrozenRange> }

/** The parts of a text at this moment: whole lines, in order, none touching the next. */
export type Parts = 'all' | FrozenRange[]

/** How many lines around a match are shown. */
const CONTEXT = 2

export const isLive = (text: LiveText | FrozenText): text is LiveText => typeof text.text !== 'string'

const lineStart = (source: string, at: number) => (at === 0 ? 0 : source.lastIndexOf('\n', at - 1) + 1)
function lineEnd(source: string, at: number) {
  const end = source.indexOf('\n', at)
  return end < 0 ? source.length : end
}

/** These parts as whole lines, joined where they touch or overlap. */
export function joined(source: string, parts: FrozenRange[]): FrozenRange[] {
  const lines = parts.map(({ from, to }) => ({ from: lineStart(source, Math.min(from, source.length)), to: lineEnd(source, Math.min(to, source.length)) }))
  const all: FrozenRange[] = []
  for (const { from, to } of lines.sort((a, b) => a.from - b.from)) {
    const last = all.at(-1)
    if (last && from <= last.to + 1) last.to = Math.max(last.to, to)
    else all.push({ from, to })
  }
  return all
}

export function partsOf(shown: Shown<LiveText> | Shown<FrozenText>): Parts {
  const { text, excerpts } = shown
  if (excerpts === 'all') return 'all'
  const offset = (at: number | Y.RelativePosition) => (typeof at === 'number' ? at : (Y.createAbsolutePositionFromRelativePosition(at, (text as Y.Text).doc!)?.index ?? 0))
  return joined(text.toString(), excerpts.map(({ from, to }) => ({ from: offset(from), to: offset(to) })))
}

/** The text with these parts of it shown; null if there are none. */
export function showing<T extends LiveText | FrozenText>(text: T, parts: Parts): Shown<T> | null {
  if (parts === 'all') return { ...text, excerpts: 'all' } as Shown<T>
  const [first, ...rest] = joined(text.text.toString(), parts)
  if (!first) return null
  // What is typed at either end is shown too.
  const range = ({ from, to }: FrozenRange) => (isLive(text) ? { from: Y.createRelativePositionFromTypeIndex(text.text, from, -1), to: Y.createRelativePositionFromTypeIndex(text.text, to) } : { from, to })
  return { ...text, excerpts: [range(first), ...rest.map(range)] } as unknown as Shown<T>
}

/** A stretch with this many more lines above and below it. */
function widened(source: string, { from, to }: FrozenRange, above: number, below: number): FrozenRange {
  let [start, end] = [lineStart(source, from), lineEnd(source, to)]
  for (let i = 0; i < above && start > 0; i++) start = lineStart(source, start - 1)
  for (let i = 0; i < below && end < source.length; i++) end = lineEnd(source, end + 1)
  return { from: start, to: end }
}

/** The lines of these matches, with those around them. */
export const around = (source: string, matches: FrozenRange[]) => joined(source, matches.map((match) => widened(source, match, CONTEXT, CONTEXT)))

/** Shows these parts too. */
export function showAlso<T extends LiveText | FrozenText>(shown: Shown<T>, parts: FrozenRange[]): Shown<T> {
  const now = partsOf(shown)
  return now === 'all' ? shown : showing<T>(shown, [...now, ...parts])!
}

/** Shows more lines on both sides of a gap, counted from 0 for the one above the first excerpt. */
export function showMore<T extends LiveText | FrozenText>(shown: Shown<T>, gap: number, lines: number): Shown<T> {
  const parts = partsOf(shown)
  if (parts === 'all') return shown
  const source = shown.text.toString()
  return showing<T>(shown, parts.map((part, i) => widened(source, part, i === gap ? lines : 0, i === gap - 1 ? lines : 0)))!
}

/** The same for one of these files; null if it isn't there any more. */
export function showMoreIn(files: BufferFile[], path: string, gap: number, lines: number): Shown<LiveText> | Shown<FrozenText> | null {
  const file = files.find((file) => file.path === path)
  return file?.kind === 'same' ? showMore(file.now as Shown<LiveText>, gap, lines) : null
}

/** The parts after an edit in one of them, which stays all there. */
export function partsAfter(source: string, parts: Parts, edits: { at: number; remove: number; insert: string }[]): Parts {
  if (parts === 'all') return 'all'
  type Edit = (typeof edits)[number]
  const past = (pos: number, { at, remove, insert }: Edit) => at + insert.length + Math.max(pos - at - remove, 0)
  // What is typed right at either end is in the part.
  const start = (from: number, edit: Edit) => (from <= edit.at ? from : past(from, edit))
  const end = (to: number, edit: Edit) => (to < edit.at ? to : past(to, edit))
  return joined(source, parts.map(({ from, to }) => ({ from: edits.reduce(start, from), to: edits.reduce(end, to) })))
}

export const areSameParts = (a: Parts, b: Parts) => a === b || (a !== 'all' && b !== 'all' && a.length === b.length && a.every(({ from, to }, i) => from === b[i].from && to === b[i].to))
