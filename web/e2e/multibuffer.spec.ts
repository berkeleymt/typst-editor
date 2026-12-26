/**
 * The multibuffer's editor state with real shared texts, without a page.
 *
 * Each test has the name of the one in Zed that its case comes from, in
 * crates/multi_buffer/src/multi_buffer_tests.rs at f8d55a03a6e2e625a8e26b69aee45035e07a6e0f,
 * Copyright Zed Industries, Inc., licensed under GPL-3.0-or-later. Where ours
 * should do something else, the test says so.
 */
import assert from 'node:assert/strict'

import { foldEffect, unfoldEffect } from '@codemirror/language'
import { EditorSelection } from '@codemirror/state'
import { expect, test } from '@playwright/test'
import fc from 'fast-check'
import * as Y from 'yjs'

import { applyEdits, changesIn, editBetween, excerptsIn, gapsOf, rangeOf, rangesOf, removedAt, type Section, sectionsBetween, sectionsOf, shownLines, textOf, wholeCharacters, wholeEdits } from '../src/lib/buffer-edit.ts'
import { type BufferFile, type BufferLine, linesOf } from '../src/lib/diff-buffer.ts'
import { colleaguesIn, cursorIn } from '../src/lib/colleagues.ts'
import { around, partsOf, showAlso, showing, showMore, showMoreIn } from '../src/lib/excerpts.ts'
import { matchesIn } from '../src/lib/matches.ts'
import { foldsIn, posOf } from '../src/lib/multibuffer.ts'
import { undoManagerFor } from '../src/lib/undo.ts'
import { offsetIn, pointIn } from '../src/lib/view.ts'
import { Buffer, frozen, live, part } from './support/buffer.ts'

const path = 'a.txt'
const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join('')
const alone = (now: ReturnType<typeof live>) => new Buffer([{ path, kind: 'same', now }])

test.describe('a file on its own', () => {
  test('empty_singleton', () => {
    const now = live('')
    const buffer = alone(now)
    expect(buffer.lines).toEqual([' '])
    expect(buffer.numbers).toEqual([1])
    buffer.type('a', 0)
    expect(now.text.toString()).toBe('a')
  })

  test('singleton', () => {
    const now = live('one\ntwo\n')
    const buffer = alone(now)
    expect(buffer.state.doc.toString()).toBe('one\ntwo\n')
    expect(buffer.numbers).toEqual([1, 2, 3])
    buffer.type('\nnew', 3)
    buffer.type('\n', buffer.state.doc.length)
    expect(now.text.toString()).toBe('one\nnew\ntwo\n\n')
    expect(buffer.state.doc.toString()).toBe('one\nnew\ntwo\n\n')
    expect(buffer.numbers).toEqual([1, 2, 3, 4, 5])
  })

  test('buffer_point_to_anchor_at_end_of_singleton_buffer', () => {
    const now = live('abc')
    const buffer = alone(now)
    expect(buffer.placeAt(3)).toEqual({ path, offset: 3 })
    expect(posOf(buffer.sections, pointIn(now, 3))).toBe(3)
  })

  test('singleton_multibuffer_anchors', () => {
    const now = live('abcd')
    const buffer = alone(now)
    const [before, after] = [-1, 0].map((side) => [0, 4].map((at) => pointIn(now, at, side)))
    buffer.type('X', 0)
    buffer.type('Y', 5)
    expect(buffer.state.doc.toString()).toBe('XabcdY')
    expect(before.map((point) => offsetIn(now, point))).toEqual([0, 5])
    expect(after.map((point) => offsetIn(now, point))).toEqual([1, 6])
  })

  test('remote', () => {
    const [ours, theirs] = [new Y.Doc(), new Y.Doc()]
    const now = live('a', ours)
    const buffer = alone(now)
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(ours))
    theirs.on('update', (update: Uint8Array) => Y.applyUpdate(ours, update))
    theirs.getText('content').insert(1, 'b')
    expect(buffer.state.doc.toString()).toBe('ab')
    theirs.getText('content').insert(2, 'c')
    expect(buffer.state.doc.toString()).toBe('abc')
  })

  test('clone_with_pending_changes', () => {
    const now = live('abc')
    const first = alone(now)
    first.type('x', 0)
    const second = alone(now)
    expect([first, second].map(({ state }) => state.doc.toString())).toEqual(['xabc', 'xabc'])
  })

  test('empty_multibuffer', () => {
    const buffer = new Buffer([])
    buffer.type('a', 0)
    expect(buffer.state.doc.toString()).toBe('')
  })
})

/** `count` lines, each with its number. */
const numbered = (count: number, word = 'line') => Array.from({ length: count }, (_, i) => `${word} ${i + 1}`)
const same = (now: ReturnType<typeof live>, name = path): BufferFile => ({ path: name, kind: 'same', now })

test.describe('which lines are shown', () => {
  test('excerpt_boundaries_and_clipping', () => {
    const [a, b] = [live(numbered(8, 'a').join('\n')), live(numbered(6, 'b').join('\n'))]
    const files = [same(part(a, [2, 3], [6, 7])), same(part(b, [4, 4]), 'b.txt')]
    const buffer = new Buffer(files)
    expect(buffer.excerpts).toEqual(['…', ' a 2', ' a 3', '…', ' a 6', ' a 7', '…', '…', ' b 4', '…'])
    expect(buffer.numbers).toEqual([2, 3, 6, 7, 4])

    a.text.insert(0, 'new\n')
    expect(buffer.lines).toEqual([' a 2', ' a 3', ' a 6', ' a 7', ' b 4'])
    expect(buffer.numbers).toEqual([3, 4, 7, 8, 4])
    expect(buffer.positionOf(path, 'new\na 1\na 2\na 3\na 4'.length)).toBe(buffer.endOfLine('a 3'))
    buffer.show(files.slice(0, 1))
    expect(buffer.state.doc.toString()).toBe('a 2\na 3\na 6\na 7')
  })

  test('excerpt_boundaries_in_subranges_with_diff_hunks', () => {
    const now = live(text(...numbered(12).filter((_, i) => i !== 5)))
    const other = live(text(...numbered(9)))
    const buffer = new Buffer([{ path, kind: 'changed', before: frozen(text(...numbered(12))), now: part(now, [1, 2], [6, 7]) }, same(part(other, [2, 3], [7, 8]), 'b.txt')])
    expect(buffer.excerpts).toEqual([' line 1', ' line 2', '…', '-line 6', ' line 7', ' line 8', '…', '…', ' line 2', ' line 3', '…', ' line 7', ' line 8', '…'])
    const { length } = buffer.state.doc
    const all = excerptsIn(buffer.sections, 0, length)
    expect(all).toHaveLength(4)
    for (let from = 0; from <= length; from++) {
      for (let to = from + 1; to <= length; to++) expect(excerptsIn(buffer.sections, from, to)).toEqual(all.filter((excerpt) => excerpt.from < to && excerpt.to >= from))
    }
  })

  /** What is shown of a text for matches in these lines, counted from 1. */
  function shownFor(source: string, ...lines: number[]) {
    const now = live(source)
    const starts = source.split('\n').map((_, i, all) => all.slice(0, i).join('\n').length + (i > 0 ? 1 : 0))
    return showing(now, around(source, lines.map((line) => ({ from: starts[line - 1], to: starts[line - 1] }))))
  }

  test('set_excerpts_for_buffer', () => {
    const source = numbered(8).join('\n')
    const other = same(live('other'), 'b.txt')
    const buffer = new Buffer([same(shownFor(source, 1, 8)!), other])
    expect(buffer.numbers).toEqual([1, 2, 3, 6, 7, 8, 1])
    buffer.show([same(shownFor(source, 1, 6)!), other])
    expect(buffer.numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 1])
    expect(buffer.excerpts).not.toContain('…')
    const { lines } = buffer.sections[1]
    expect(shownFor(source)).toBeNull()
    buffer.show([other])
    expect(buffer.lines).toEqual([' other'])
    expect(buffer.sections[0].lines).toBe(lines)
  })

  test('set_excerpts_for_buffer_ordering', () => {
    const now = part(live(numbered(20).join('\n')), [15, 16], [2, 4], [5, 6], [3, 5], [9, 10])
    const buffer = new Buffer([same(now)])
    expect(buffer.numbers).toEqual([2, 3, 4, 5, 6, 9, 10, 15, 16])
    now.text.delete(0, 'line 1\nline 2\nline 3\n'.length)
    expect(buffer.lines).toEqual([4, 5, 6, 9, 10, 15, 16].map((n) => ` line ${n}`))
    now.text.delete(now.text.toString().indexOf('line 7'), 'line 7\nline 8\n'.length)
    expect(buffer.excerpts).toEqual([...[4, 5, 6, 9, 10].map((n) => ` line ${n}`), '…', ' line 15', ' line 16', '…'])
  })

  test('random_set_ranges', () => {
    const texts = fc.array(fc.constantFrom('', 'a', 'bcd'), { minLength: 1, maxLength: 30 }).map((lines) => lines.join('\n'))
    fc.assert(
      fc.property(texts, fc.array(fc.tuple(fc.nat(60), fc.nat(5)), { minLength: 1, maxLength: 8 }), (source, picks) => {
        const matches = picks.map(([at, length]) => ({ from: Math.min(at, source.length), to: Math.min(at + length, source.length) }))
        const parts = around(source, matches)
        parts.forEach(({ from, to }, i) => {
          expect(from === 0 || source[from - 1] === '\n').toBe(true)
          expect(to === source.length || source[to] === '\n').toBe(true)
          // At least one whole line is left out in between.
          if (i > 0) expect(from).toBeGreaterThan(parts[i - 1].to + 1)
        })
        for (const { from, to } of matches) expect(parts.some((part) => part.from <= from && to <= part.to)).toBe(true)
        const now = live(source)
        expect(partsOf(showing(now, parts)!)).toEqual(parts)
      }),
    )
  })

  const look = { words: 'badger', matchCase: false, wholeWord: false }
  const found = (now: ReturnType<typeof live>) => showing(now, around(now.text.toString(), matchesIn(now.text.toString(), look)))!
  const withBadgerAt = (n: number, count = 12) => numbered(count).toSpliced(n - 1, 1, 'A badger').join('\n')

  test('set_anchored_excerpts_for_path', () => {
    const buffer = new Buffer([same(found(live(withBadgerAt(6))), 'a.txt'), same(found(live(withBadgerAt(1))), 'b.txt')])
    expect(buffer.excerpts).toEqual(['…', ' line 4', ' line 5', ' A badger', ' line 7', ' line 8', '…', ' A badger', ' line 2', ' line 3', '…'])
    const marked = buffer.sections.flatMap(({ file, source }) => matchesIn(source!.text, look).flatMap(({ from, to }) => rangesOf(buffer.sections, file.path, from, to)))
    expect(marked.map(({ from, to }) => buffer.state.doc.sliceString(from, to))).toEqual(['badger', 'badger'])
  })

  test('every way to write a sigma is the same letter without its case', () => {
    for (const words of ['λόγος', 'ΛΌΓΟΣ', 'λόγοσ']) expect(matchesIn('ΛΌΓΟΣ λόγος', { ...look, words })).toEqual([{ from: 0, to: 5 }, { from: 6, to: 11 }])
  })

  test('set_anchored_excerpts_after_edit', () => {
    const now = live(withBadgerAt(6))
    now.text.insert(0, 'new\n')
    expect(alone(found(now)).excerpts).toEqual(['…', ' line 4', ' line 5', ' A badger', ' line 7', ' line 8', '…'])
    now.text.delete(now.text.toString().indexOf('badger'), 6)
    expect(showing(now, around(now.text.toString(), matchesIn(now.text.toString(), look)))).toBeNull()
  })

  test('set_excerpts_for_path_reuses_excerpts_after_edits_shift_anchors', () => {
    const now = live(withBadgerAt(6))
    const before = found(now)
    const buffer = alone(before)
    now.text.insert(0, 'new\n')
    const { doc } = buffer.state
    buffer.show([same(found(now))])
    expect(partsOf(found(now))).toEqual(partsOf(before))
    expect(buffer.state.doc.eq(doc)).toBe(true)
  })

  test('expand_excerpts_with_anchor_for_removed_path', () => {
    const [a, b] = [same(found(live(withBadgerAt(6))), 'a.txt'), same(found(live(withBadgerAt(6))), 'b.txt')]
    expect(showMoreIn([b], 'a.txt', 0, 1)).toBeNull()
    expect(partsOf(showMoreIn([a, b], 'a.txt', 0, 1)!)).not.toEqual(partsOf(found(live(withBadgerAt(6)))))
  })

  // Zed drops the excerpts that the new list doesn't touch.
  test('update_excerpt_ranges_for_path', () => {
    const now = live(numbered(20).join('\n'))
    const linesAt = (first: number, last: number) => partsOf(part(now, [first, last])) as { from: number; to: number }[]
    const shown = showAlso(part(now, [3, 5], [12, 13]), linesAt(4, 6))
    expect(new Buffer([same(shown)]).numbers).toEqual([3, 4, 5, 6, 12, 13])
  })

  test('expand_excerpts', () => {
    const now = live(numbered(12).join('\n'))
    const byOne = (shown: typeof now) => (partsOf(shown) as unknown[]).reduceRight<typeof now>((all, _, i) => showMore(all, i + 1, 1), showMore(shown, 0, 1))
    let shown = part(now, [2, 3], [7, 8])
    const buffer = new Buffer([same(shown)])
    buffer.show([same((shown = byOne(shown)))])
    expect(buffer.numbers).toEqual([1, 2, 3, 4, 6, 7, 8, 9])
    buffer.show([same((shown = byOne(shown)))])
    expect(buffer.numbers).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
    buffer.show([same((shown = byOne(byOne(byOne(shown)))))])
    expect(buffer.excerpts).toEqual(numbered(12).map((line) => ` ${line}`))
  })

  test('ranges_grouped_by_excerpt_path_skips_stale_ranges', () => {
    const texts = ['a', 'b', 'c'].map((name) => live(text(name)))
    const files = texts.map((now, i) => same(now, `${i}.txt`))
    const buffer = new Buffer(files)
    buffer.show([files[0], files[2]])
    expect(['0.txt', '1.txt', '2.txt'].map((name) => rangesOf(buffer.sections, name, 0, 1))).toEqual([[{ from: 0, to: 1 }], [], [{ from: 3, to: 4 }]])
  })

  test('set_excerpts_for_path_reuses_excerpts_when_only_primary_changes', () => {
    const now = live(numbered(20).join('\n'))
    const buffer = new Buffer([same(shownFor(now.text.toString(), 10)!)])
    const shown = () => showing(now, around(now.text.toString(), [{ from: 63, to: 65 }]))!
    buffer.show([same(shown())])
    const { doc, sections } = { doc: buffer.state.doc, sections: buffer.sections }
    buffer.show([same(shown())])
    expect(buffer.state.doc).toBe(doc)
    expect(buffer.sections[0].lines).toBe(sections[0].lines)

    // set_excerpts_for_path_reuses_excerpts_after_edits_shift_anchors
    now.text.insert(0, 'above\n')
    const { lines } = buffer.sections[0]
    buffer.show([same(showing(now, around(now.text.toString(), [{ from: 69, to: 71 }]))!)])
    expect(buffer.state.doc.eq(doc)).toBe(true)
    expect(buffer.sections[0].lines).toBe(lines)
  })

  test('remove_excerpts_for_paths', () => {
    const files = ['a', 'b', 'c', 'd'].map((name) => same(part(live(text(...numbered(9, name))), [2, 3], [7, 7]), name))
    const [together, oneByOne] = [new Buffer(files), new Buffer(files)]
    together.show([files[1]])
    for (const left of [files.slice(1), files.slice(1, 3), files.slice(1, 2)]) oneByOne.show(left)
    expect(together.excerpts).toEqual(oneByOne.excerpts)
    expect(together.state.doc.eq(oneByOne.state.doc)).toBe(true)
    const { doc } = together.state
    together.show([files[1]])
    expect(together.state.doc).toBe(doc)
  })

  test('set_excerpts_for_buffer_rename', () => {
    const [old, next] = [live(text('one', 'old', 'three')), live(text('one', 'new', 'three'))]
    const buffer = new Buffer([same(old)])
    buffer.dispatch({ selection: { anchor: buffer.startOf('old') + 1 } })
    buffer.show([same(next)])
    expect(buffer.lines).toEqual([' one', ' new', ' three', ' '])
    buffer.type('X', buffer.startOf('new'))
    expect([old, next].map(({ text }) => text.toString())).toEqual([text('one', 'old', 'three'), text('one', 'Xnew', 'three')])
  })

  test('set_excerpts_for_path_replaces_previous_buffer', () => {
    const [old, next] = [live(text(...numbered(9))), live(text(...numbered(9, 'other')))]
    const buffer = new Buffer([same(part(old, [4, 6]))])
    const [was, is] = [pointIn(old, 30), pointIn(next, 30)]
    buffer.show([same(part(next, [2, 3]))])
    expect(buffer.lines).toEqual([' other 2', ' other 3'])
    expect(posOf(buffer.sections, was)).toBeNull()
    expect(posOf(buffer.sections, is)).not.toBeNull()
  })
})

test.describe('places and selections', () => {
  const both = () => {
    const [a, b] = [live('abcd'), live('efghi')]
    return { a, b, buffer: new Buffer([same(a), same(b, 'b.txt')]) }
  }

  test('multibuffer_anchors', () => {
    const { a, b, buffer } = both()
    const ends = [a, b].flatMap((now) => [0, now.text.length].flatMap((at) => [-1, 0].map((side) => pointIn(now, at, side))))
    buffer.type('W', 0)
    buffer.type('X', buffer.end(path))
    buffer.type('Y', buffer.end(path) + 1)
    buffer.type('Z', buffer.end('b.txt'))
    expect([a, b].map(({ text }) => text.toString())).toEqual(['WabcdX', 'YefghiZ'])
    expect(ends.map((point) => posOf(buffer.sections, point))).toEqual([0, 1, 5, 6, 7, 8, 13, 14])
  })

  test('excerpts_containment_functions', () => {
    const now = live(numbered(9).join('\n'))
    const buffer = new Buffer([same(part(now, [2, 2], [5, 6])), same(live('next'), 'b.txt')])
    const { sections } = buffer
    const all = excerptsIn(sections, 0, buffer.state.doc.length)
    expect(all.map(({ from, to }) => [from, to])).toEqual([[0, 6], [7, 20], [21, 25]])
    for (let pos = 0; pos <= buffer.state.doc.length; pos++) expect(excerptsIn(sections, pos, pos)).toEqual([all.findLast(({ from }) => from <= pos)])
    expect(excerptsIn(sections, 1, 7)).toEqual([all[0]])
    expect(excerptsIn(sections, 1, 21)).toEqual(all.slice(0, 2))
    expect(excerptsIn(sections, 1, 22)).toEqual(all)
  })

  test('range_to_buffer_ranges', () => {
    const [a, b] = [live('abcd'), live('')]
    const buffer = new Buffer([same(a), same(b, 'b.txt')])
    expect(excerptsIn(buffer.sections, 1, buffer.state.doc.length).map(({ section }) => section.file.path)).toEqual([path, 'b.txt'])
    const second = both()
    second.buffer.type('', 2, 7)
    expect([second.a, second.b].map(({ text }) => text.toString())).toEqual(['ab', 'ghi'])
  })

  test('range_to_buffer_ranges_zero_length_at_excerpt_boundary', () => {
    const { buffer } = both()
    expect(buffer.placeAt(4)).toEqual({ path, offset: 4 })
    expect(buffer.placeAt(5)).toEqual({ path: 'b.txt', offset: 0 })
  })

  test('buffer_range_to_excerpt_ranges', () => {
    const now = live(text('one', 'three', 'four', 'five', 'six'))
    const buffer = new Buffer([{ path, kind: 'changed', before: frozen(text('one', 'two', 'three', 'four', 'five', 'six')), now: part(now, [1, 3], [5, 5]) }])
    expect(buffer.excerpts).toEqual([' one', '-two', ' three', ' four', '…', ' six'])
    const shown = (from: string, to: string) => {
      const source = now.text.toString()
      return rangesOf(buffer.sections, path, source.indexOf(from), source.indexOf(to) + to.length).map(({ from, to }) => buffer.state.sliceDoc(from, to))
    }
    expect(shown('hree', 'fo')).toEqual(['hree\nfo'])
    expect(shown('ne', 'th')).toEqual(['ne', 'th'])
    expect(shown('ur', 'si')).toEqual(['ur', 'si'])
    expect(shown('five', 'five')).toEqual([])
  })

  test('map_excerpt_ranges', () => {
    const now = live(numbered(9).join('\n'))
    const buffer = new Buffer([same(part(now, [2, 3], [7, 8]))])
    const whole = (from: number, to: number) => rangeOf(buffer.sections, path, from, to)
    expect(whole(8, 12)).toEqual({ from: 1, to: 5 })
    expect(buffer.placeAt(1)).toEqual({ path, offset: 8 })
    expect(whole(8, 45)).toBeNull()
    // Only its end is shown.
    expect(whole(2, 12)).toBeNull()
  })

  test('diff_boundary_anchors', () => {
    const now = live(text('one', 'three'))
    const buffer = new Buffer([{ path, kind: 'changed', before: frozen(text('one', 'two', 'three')), now }])
    const [above, below] = [pointIn(now, 3, -1), pointIn(now, 4)]
    expect([above, below].map((point) => posOf(buffer.sections, point))).toEqual([buffer.endOfLine('one'), buffer.startOf('three')])
  })

  test('summaries_for_anchors', () => {
    const [a, b] = [live(text('one')), live(text('NEW', 'LINES'))]
    const buffer = new Buffer([same(a), { path: 'b.txt', kind: 'changed', before: frozen(text('old', 'lines'), 'b.txt'), now: b }])
    expect(buffer.sections[1].from).toBe(buffer.startOf('old'))
    expect(buffer.sections[1].from).toBeLessThan(posOf(buffer.sections, pointIn(b, 0))!)
  })

  // Zed puts it at the start of the next file.
  test('resolving_max_anchor_for_buffer', () => {
    const now = live(numbered(9).join('\n'))
    const buffer = new Buffer([same(part(now, [2, 3])), same(live('next'), 'b.txt')])
    expect(posOf(buffer.sections, pointIn(now, now.text.length))).toBe(buffer.endOfLine('line 3'))
  })

  test('is_valid_anchor_past_last_excerpt_for_buffer', () => {
    const now = live(numbered(9).join('\n'))
    const buffer = new Buffer([same(part(now, [2, 3]))])
    expect(rangesOf(buffer.sections, path, 20, 20)).toHaveLength(1)
    expect(rangesOf(buffer.sections, path, 21, 21)).toEqual([])
  })

  test('stale_anchor_after_buffer_removal_and_path_reuse', () => {
    const [a, b, again] = [live(text('first')), live(text('one', 'two')), live(text('one', 'two'))]
    const buffer = new Buffer([same(a), same(b, 'b.txt')])
    const cursor = buffer.startOf('two') + 2
    buffer.dispatch({ selection: { anchor: cursor } })
    buffer.show([same(a)])
    expect(buffer.state.selection.main.head).toBe(buffer.state.doc.length)
    buffer.show([same(a), same(again, 'b.txt')])
    expect(buffer.placeAt(buffer.state.selection.main.head)?.path).toBe(path)
  })

  test('cannot_seek_backward_after_excerpt_replacement', () => {
    const now = live(numbered(20).join('\n'))
    const buffer = new Buffer([same(part(now, [2, 4], [9, 11], [16, 18]))])
    buffer.state = buffer.state.update({ selection: EditorSelection.create(['line 17', 'line 3', 'line 10'].map((line) => EditorSelection.cursor(buffer.startOf(line)))) }).state
    buffer.show([same(part(now, [3, 3], [8, 10]))])
    expect(buffer.state.selection.ranges.map(({ head }) => head)).toEqual([buffer.startOf('line 3'), buffer.startOf('line 10'), buffer.endOfLine('line 10')])
  })

  /** Two places are in the same order in the tab as in their text. */
  const isInOrder = ({ sections }: Buffer, points: Parameters<typeof posOf>[1][]) => {
    const at = points.map((point) => posOf(sections, point)).filter((pos) => pos !== null)
    expect(at).toEqual(at.toSorted((a, b) => a - b))
  }

  test('stale_path_anchor_comparison_tracks_resolution', () => {
    const [a, old, next] = ['a', 'old', 'next'].map((word) => live(text(...numbered(6, word))))
    const buffer = new Buffer([same(a), same(old, 'b.txt')])
    const points = [pointIn(a, 3), pointIn(old, 3), pointIn(next, 3), pointIn(next, 9)]
    isInOrder(buffer, points)
    buffer.show([same(a), same(next, 'b.txt')])
    isInOrder(buffer, points)
    expect(points.map((point) => posOf(buffer.sections, point) !== null)).toEqual([true, false, true, true])
  })

  test('collapsed_plain_anchor_resolves_past_deleted_hunk_rows', () => {
    const now = live(text('one', 'gone', 'three'))
    const buffer = new Buffer([{ path, kind: 'changed', before: frozen(text('one', 'two', 'three')), now }])
    const place = pointIn(now, 'one\ngone\n'.length)
    now.text.delete('one\n'.length, 'gone\n'.length)
    expect(buffer.lines).toEqual([' one', '-two', ' three', ' '])
    expect(posOf(buffer.sections, place)).toBe(buffer.startOf('three'))
  })

  test('anchor_comparison_tracks_resolution', () => {
    const edits = fc.array(fc.record({ file: fc.nat(1), at: fc.nat(40), remove: fc.nat(8), insert: fc.constantFrom('', 'x', '\n', 'y\nz\n') }), { maxLength: 8 })
    fc.assert(
      fc.property(edits, fc.boolean(), (edits, isReplaced) => {
        const texts = [live(text(...numbered(6, 'a'))), live(text(...numbered(6, 'b')))]
        const before = [frozen(text(...numbered(6, 'a').filter((_, i) => i % 2 === 0))), frozen(text(...numbered(7, 'b')), 'b.txt')]
        const files = (now: typeof texts): BufferFile[] => now.map((now, i) => ({ path: before[i].id.path, kind: 'changed', before: before[i], now }))
        const buffer = new Buffer(files(texts))
        const points = texts.flatMap((now) => Array.from({ length: 8 }, (_, i) => pointIn(now, i * 3)))
        for (const { file, at, remove, insert } of edits) {
          const { text: shared } = texts[file]
          const from = Math.min(at, shared.length)
          shared.doc!.transact(() => {
            shared.delete(from, Math.min(remove, shared.length - from))
            shared.insert(from, insert)
          })
          isInOrder(buffer, points)
        }
        if (isReplaced) buffer.show(files([texts[0], live('new')]))
        else buffer.show(files(texts).slice(1))
        isInOrder(buffer, points)
      }),
    )
  })
})

test.describe('typing in excerpts', () => {
  const setUp = (...parts: [number, number][]) => {
    const now = live(text(...numbered(12)))
    return { now, buffer: new Buffer([same(part(now, ...parts))]) }
  }
  const without = (...gone: number[]) => text(...numbered(12).filter((_, i) => !gone.includes(i + 1)))

  test('what is typed at either end of an excerpt is shown, and nothing hidden changes', () => {
    const { now, buffer } = setUp([3, 4], [8, 9])
    buffer.type('new\n', buffer.startOf('line 8'))
    buffer.type('\nlast', buffer.endOfLine('line 4'))
    expect(buffer.excerpts).toEqual(['…', ' line 3', ' line 4', ' last', '…', ' new', ' line 8', ' line 9', '…'])
    expect(buffer.numbers).toEqual([3, 4, 5, 9, 10, 11])
    expect(now.text.toString()).toBe(text(...numbered(4), 'last', ...numbered(12).slice(4, 7), 'new', ...numbered(12).slice(7)))
  })

  test('deleting between excerpts leaves the lines between them', () => {
    const { now, buffer } = setUp([3, 4], [8, 9])
    const start = buffer.excerpts
    const edge = buffer.startOf('line 8')
    buffer.dispatch({ selection: { anchor: edge } })
    buffer.type('', edge - 1, edge)
    expect(buffer.excerpts).toEqual(start)

    buffer.type('X', buffer.startOf('line 4') + 2, edge + 2)
    expect(buffer.lines).toEqual([' line 3', ' liX', ' ne 8', ' line 9'])
    expect(now.text.toString()).toContain('liX\nline 5\nline 6\nline 7\nne 8\n')
    buffer.undo.undo()
    expect(buffer.excerpts).toEqual(start)
    expect(now.text.toString()).toBe(without())
  })

  test('a whole line goes with its line break, also the last one of an excerpt', () => {
    const { now, buffer } = setUp([3, 4], [8, 9])
    buffer.type('', buffer.startOf('line 4'), buffer.startOf('line 8'))
    expect(now.text.toString()).toBe(without(4))
    // There is always a line to type in.
    buffer.type('', buffer.startOf('line 3'), buffer.startOf('line 3') + 'line 3\n'.length)
    expect(buffer.sections[0].lines.length).toBeGreaterThan(0)
    expect(now.text.toString().split('\n')).toEqual(expect.arrayContaining(['line 8', 'line 9', 'line 12']))
  })

  test('deleting everything that is shown deletes only that', () => {
    const { now, buffer } = setUp([3, 4], [8, 9])
    buffer.type('', 0, buffer.state.doc.length)
    const left = now.text.toString()
    for (const n of [1, 2, 5, 6, 7, 10, 11, 12]) expect(left).toContain(`line ${n}\n`)
    for (const n of [3, 4, 8, 9]) expect(left).not.toContain(`line ${n}\n`)
    buffer.undo.undo()
    expect(now.text.toString()).toBe(without())
    expect(buffer.numbers).toEqual([3, 4, 8, 9])
  })
})

test.describe('changed and removed lines', () => {
  const changed = (before: string, now: string) => {
    const shared = live(now)
    return { now: shared.text, buffer: new Buffer([{ path, kind: 'changed', before: frozen(before), now: shared, canEdit: true }]) }
  }

  test('basic_diff_hunks', () => {
    const now = live(text('ZERO', 'one', 'TWO', 'three', 'six'))
    const shown = new Buffer([{ path, kind: 'changed', before: frozen(text('one', 'two', 'three', 'four', 'five', 'six')), now }])
    const hidden = alone(now)
    expect(shown.lines).toEqual(['+ZERO', ' one', '-two', '+TWO', ' three', '-four', '-five', ' six', ' '])
    expect(hidden.lines).toEqual([' ZERO', ' one', ' TWO', ' three', ' six', ' '])

    now.text.insert(0, 'above\n')
    expect(shown.lines).toEqual(['+above', '+ZERO', ' one', '-two', '+TWO', ' three', '-four', '-five', ' six', ' '])
    expect(shown.numbers).toEqual([1, 2, 3, 2, 4, 5, 4, 5, 6, 7])
    expect(hidden.lines).toEqual([' above', ' ZERO', ' one', ' TWO', ' three', ' six', ' '])
  })

  // With removed lines hidden, the file editor's marks find them; change-marks.spec.ts has those.
  test('diff_hunks_in_range', () => {
    const { buffer } = changed(text('one', 'two', 'three', 'four', 'five', 'six'), text('ZERO', 'one', 'TWO', 'three', 'six'))
    const all = changesIn(buffer.sections, 0, buffer.state.doc.length)
    expect(all.map(({ lines }) => lines)).toEqual([
      { from: 0, to: 1, old_from: 0, old_to: 0 },
      { from: 2, to: 3, old_from: 1, old_to: 2 },
      { from: 4, to: 4, old_from: 3, old_to: 5 },
    ])
    const [one, three] = [buffer.startOf('one'), buffer.startOf('three')]
    expect(changesIn(buffer.sections, one, three)).toEqual([all[1]])
    expect(changesIn(buffer.sections, 0, three).at(-1)).toEqual(all[1])
    expect(changesIn(buffer.sections, three, three)).toEqual([])
  })

  test('diff_hunks_in_range_query_starting_at_added_row', () => {
    const { buffer } = changed(text('one', 'two', 'three'), text('one', 'TWO', 'three'))
    const added = buffer.startOf('TWO')
    expect(changesIn(buffer.sections, added, added)).toMatchObject([{ path, from: buffer.startOf('two'), to: buffer.endOfLine('TWO'), lines: { from: 1, to: 2, old_from: 1, old_to: 2 } }])
  })

  test('diff_hunks_with_multiple_excerpts', () => {
    const [a, b] = [live(text('one', 'TWO')), live(text('1', '3'))]
    const buffer = new Buffer([
      { path, kind: 'changed', before: frozen(text('one', 'two')), now: a },
      { path: 'b.txt', kind: 'changed', before: frozen(text('1', '2', '3'), 'b.txt'), now: b },
    ])
    expect(buffer.lines).toEqual([' one', '-two', '+TWO', ' ', ' 1', '-2', ' 3', ' '])
    expect(buffer.placeAt(buffer.startOf('TWO'))).toEqual({ path, offset: 4 })
    expect(buffer.placeAt(buffer.startOf('3'))).toEqual({ path: 'b.txt', offset: 2 })
    expect(buffer.placeAt(buffer.startOf('2'))).toBeNull()
    expect(removedAt(buffer.sections[1], buffer.startOf('2'))).toBe(2)

    buffer.type('zero\n', 0)
    expect(buffer.lines).toEqual(['+zero', ' one', '-two', '+TWO', ' ', ' 1', '-2', ' 3', ' '])
    expect(a.text.toString()).toBe(text('zero', 'one', 'TWO'))
    expect(b.text.toString()).toBe(text('1', '3'))
  })

  test('empty_diff_excerpt', () => {
    const [a, b] = [live(text('one', 'two')), live(text('next'))]
    const buffer = new Buffer([
      { path, kind: 'changed', before: frozen(text('one', 'two')), now: a },
      { path: 'b.txt', kind: 'same', now: b },
    ])
    a.text.delete(0, a.text.length)
    expect(buffer.lines).toEqual(['-one', '-two', ' ', ' next', ' '])
    buffer.type('one\ntwo', buffer.end(path))
    expect(a.text.toString()).toBe('one\ntwo')
    expect(buffer.lines).toEqual([' one', ' two', ' next', ' '])
    buffer.undo.undo()
    expect(buffer.lines).toEqual(['-one', '-two', ' ', ' next', ' '])
    expect(b.text.toString()).toBe(text('next'))
  })

  // Zed shows an empty line after the removed one.
  test('trailing_deletion_without_newline', () => {
    const { buffer, now } = changed('one\ntwo', 'one')
    expect(buffer.lines).toEqual([' one', '-two'])
    buffer.type('\nthree', buffer.endOfLine('two'))
    expect(now.toString()).toBe('one\nthree')
    expect(buffer.lines).toEqual([' one', '-two', '+three'])
  })

  test('repeatedly_expand_a_diff_hunk', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`)
    const { buffer } = changed(text(...lines), text(...lines, 'new'))
    const [fold] = foldsIn(buffer.state, 0, buffer.state.doc.length)
    const inside = ['line 3', 'line 9'].map(buffer.startOf.bind(buffer))
    for (const pos of inside) expect(foldsIn(buffer.state, pos, pos)).toEqual([fold])
    for (const _ of inside) {
      buffer.dispatch({ effects: unfoldEffect.of(fold) })
      expect(foldsIn(buffer.state, 0, buffer.state.doc.length)).toEqual([])
      expect(buffer.lines).toEqual([...lines.map((line) => ` ${line}`), '+new', ' '])
    }
    buffer.dispatch({ effects: foldEffect.of(fold) })
    expect(foldsIn(buffer.state, 0, buffer.state.doc.length)).toEqual([fold])
  })

  test('editing_text_in_diff_hunks', () => {
    const { buffer, now } = changed(text('four', 'five', 'six', 'seven'), text('FOUR', 'five', 'seven'))
    const start = buffer.lines
    expect(start).toEqual(['-four', '+FOUR', ' five', '-six', ' seven', ' '])
    buffer.type('\n', buffer.startOf('FOUR') + 2)
    expect(buffer.lines).toEqual(['-four', '+FO', '+UR', ' five', '-six', ' seven', ' '])
    buffer.undo.undo()
    expect(buffer.lines).toEqual(start)

    buffer.type('', buffer.endOfLine('five'), buffer.endOfLine('five') + 1)
    expect(now.toString()).toBe(text('FOUR', 'fiveseven'))
    buffer.undo.undo()
    expect(buffer.lines).toEqual(start)

    buffer.type('x', buffer.startOf('six') + 1)
    expect(buffer.lines).toEqual(start)

    // Zed joins `seven` to it, which wasn't selected.
    buffer.type('fty-', buffer.startOf('five') + 2, buffer.startOf('six') + 1)
    expect(now.toString()).toBe(text('FOUR', 'fifty-', 'seven'))
  })
})

test.describe('changed words', () => {
  /** The changed lines, with the words that are marked in them. */
  function words(before: string, now: string) {
    const marked = ({ kind, text, words }: BufferLine) => [kind, ...words.map(({ from, to }) => text.slice(from, to))]
    return linesOf({ path, kind: 'changed', before: frozen(before), now: frozen(now) }).lines.filter(({ kind }) => kind !== 'same').map(marked)
  }

  test('word_diff_simple_replacement', () => {
    expect(words('hello world foo bar\n', 'hello WORLD foo BAR\n')).toEqual([
      ['removed', 'world', 'bar'],
      ['added', 'WORLD', 'BAR'],
    ])
  })

  test('word_diff_white_space', () => {
    expect(words('hello world foo bar\n', '    hello world foo bar\n')).toEqual([['removed'], ['added', '    ']])
  })

  test('word_diff_consecutive_modified_lines', () => {
    expect(words('aaa bbb\nccc ddd\n', 'aaa BBB\nccc DDD\n')).toEqual([
      ['removed', 'bbb'],
      ['removed', 'ddd'],
      ['added', 'BBB'],
      ['added', 'DDD'],
    ])
  })

  // Zed marks no words.
  test('word_diff_modified_lines_with_deletion_between', () => {
    expect(words('aaa bbb\ndeleted line\nccc ddd\n', 'aaa BBB\nccc DDD\n')).toEqual([
      ['removed', 'bbb'],
      ['removed'],
      ['removed', 'ddd'],
      ['added', 'BBB'],
      ['added', 'DDD'],
    ])
  })

  test('word_diff_expanded_cjk', () => {
    expect(words('第一行 你好世界\n', '第一行 你好中国\n')).toEqual([
      ['removed', '世界'],
      ['added', '中国'],
    ])
  })

  test('word_diff_byte_132_expanded', () => {
    const start = `${'a'.repeat(129)} `
    expect(words(`${start}hello world\n`, `${start}hello WORLD\n`)).toEqual([
      ['removed', 'world'],
      ['added', 'WORLD'],
    ])
  })
})

test.describe('undo', () => {
  // Zed takes back C, D and E together.
  test('history', () => {
    const [one, two] = [live('one'), live('two')]
    const both = new Buffer([same(one, 'a.txt'), same(two, 'b.txt')])
    const own = alone(one)
    const texts = () => [one.text.toString(), two.text.toString()]
    const typeInBoth = () => both.dispatch({ changes: [both.startOf('one'), both.startOf('two')].map((from) => ({ from, insert: 'AB' })), userEvent: 'input.type' })

    typeInBoth()
    expect(texts()).toEqual(['ABone', 'ABtwo'])
    both.undo.stopCapturing()
    both.type('C', 2)
    own.undo.stopCapturing()
    own.type('D', 3)
    own.undo.stopCapturing()
    own.type('E', 4)
    expect(texts()).toEqual(['ABCDEone', 'ABtwo'])
    for (const after of ['ABCDone', 'ABCone', 'ABone']) {
      both.undo.undo()
      expect(texts()).toEqual([after, 'ABtwo'])
    }
    both.undo.undo()
    expect(texts()).toEqual(['one', 'two'])
    both.undo.redo()
    expect(texts()).toEqual(['ABone', 'ABtwo'])
    expect(both.lines).toEqual([' ABone', ' ABtwo'])

    // Undone in one file only, the two halves come back one at a time.
    undoManagerFor(one.text).undo()
    expect(texts()).toEqual(['one', 'ABtwo'])
    both.undo.undo()
    expect(texts()).toEqual(['one', 'two'])
    both.undo.redo()
    expect(texts().filter((text) => text.startsWith('AB'))).toHaveLength(1)
    both.undo.redo()
    expect(texts()).toEqual(['ABone', 'ABtwo'])

    both.undo.undo()
    both.undo.undo()
    expect(texts()).toEqual(['one', 'two'])
    both.type('new', both.end('b.txt'))
    both.undo.redo()
    expect(texts()).toEqual(['one', 'twonew'])
  })
})

test.describe("colleagues' cursors", () => {
  /** Puts a colleague's cursor in a text, as it comes in from the server. */
  function join({ text, awareness }: ReturnType<typeof live>, name: string, anchor: number, head = anchor) {
    const client = [...awareness.getStates().keys()].length + 1000
    const at = (offset: number) => Y.relativePositionToJSON(Y.createRelativePositionFromTypeIndex(text, offset))
    awareness.states.set(client, { user: { name, color: 'red', colorLight: 'pink' }, cursor: { anchor: at(anchor), head: at(head) } })
  }
  const seenIn = (buffer: Buffer) =>
    colleaguesIn(buffer.sections).map(({ user, head, selected }) => [user.name, head, ...selected.map(({ from, to }) => buffer.state.sliceDoc(from, to))])

  test('remote_selections_in_range', () => {
    const [a, b] = [live(numbered(9).join('\n')), live('other')]
    const shown = same(part(a, [2, 3], [7, 8]))
    const buffer = new Buffer([shown, same(b, 'b.txt')])
    const lineAt = (line: number) => a.text.toString().indexOf(numbered(9)[line - 1])
    a.awareness.setLocalState({ cursor: { anchor: Y.createRelativePositionFromTypeIndex(a.text, lineAt(2)), head: Y.createRelativePositionFromTypeIndex(a.text, lineAt(2)) } })
    join(a, 'Bob', lineAt(7))
    join(a, 'Cat', lineAt(5))
    join(b, 'Dan', 1, 3)
    const other = buffer.startOf('other')
    expect(seenIn(buffer)).toEqual([['Bob', buffer.startOf(numbered(9)[6])], ['Cat', null], ['Dan', other + 3, 'th']])

    // Lines typed above, another order and a new name move them along.
    a.text.insert(0, 'new\n')
    expect(seenIn(buffer)[0]).toEqual(['Bob', buffer.startOf(numbered(9)[6])])
    buffer.show([same(b, 'moved.txt'), shown])
    expect(seenIn(buffer)).toEqual([['Dan', 3, 'th'], ['Bob', buffer.startOf(numbered(9)[6])], ['Cat', null]])
    buffer.show([shown])
    expect(seenIn(buffer).map(([name]) => name)).toEqual(['Bob', 'Cat'])
  })

  test('a cursor that is not one is left out', () => {
    const a = live('one')
    for (const cursor of [5, {}, { anchor: null, head: 'x' }]) a.awareness.states.set(1000 + a.awareness.states.size, { cursor, user: null })
    join(a, 'Bob', 2)
    expect(seenIn(new Buffer([same(a)]))).toEqual([['Bob', 2]])
  })

  test('what others see selected stops at lines left out', () => {
    const a = live(numbered(9).join('\n'))
    const buffer = new Buffer([same(part(a, [2, 3], [7, 8]))])
    const [second, eighth] = [buffer.startOf(numbered(9)[1]), buffer.startOf(numbered(9)[7])]
    const sent = (anchor: number, head: number) => {
      const { cursor } = cursorIn(buffer.sections, { anchor, head })!
      const [from, to] = [cursor.anchor, cursor.head].map((place) => Y.createAbsolutePositionFromRelativePosition(place, a.text.doc!)!.index)
      return a.text.toString().slice(Math.min(from, to), Math.max(from, to))
    }
    expect(sent(second, eighth)).toBe(`${numbered(9)[6]}\n`)
    expect(sent(eighth, second)).toBe(numbered(9).slice(1, 3).join('\n'))
  })
})

test.describe('speed and random edits', () => {
  test('remote_selections_in_range_skips_buffers_without_them', () => {
    const texts = Array.from({ length: 200 }, (_, i) => live(`${i} a\n${i} b`))
    const { text, awareness } = texts[100]
    const place = Y.createRelativePositionFromTypeIndex(text, 2)
    awareness.states.set(1000, { cursor: { anchor: place, head: place } })
    const looked = new Set<string>()
    const watched = sectionsOf(texts.map((now, i) => same(now, `${i}.txt`))).map((section): Section => ({
      ...section,
      get lines() {
        looked.add(section.file.path)
        return section.lines
      },
    }))
    expect(colleaguesIn(watched)).toMatchObject([{ head: watched[100].from + 2 }])
    expect([...looked]).toEqual(['100.txt'])
  })

  test('excerpt_boundaries_in_range_stops_at_range_end', () => {
    const files = Array.from({ length: 200 }, (_, i) => same(live(`${i} a\n${i} b\n${i} c`), `${i}.txt`))
    const looked = new Set<string>()
    const watched = sectionsOf(files).map((section): Section => ({
      ...section,
      get lines() {
        looked.add(section.file.path)
        return section.lines
      },
    }))
    const { from } = watched[100]
    expect(sectionsBetween(watched, from, from + 10).map(({ file }) => file.path)).toEqual(['100.txt'])
    expect(excerptsIn(watched, from, from + 10)).toHaveLength(1)
    changesIn(watched, from, from + 10)
    expect([...looked]).toEqual(['100.txt'])
  })

  test('text_for_range_with_diff_transform_boundary_inside_multibyte_character', () => {
    // Their first halves are the same.
    const now = live('a😀b')
    const edit = editBetween('a😀b', 'a😁b')
    expect(wholeCharacters('a😀b', edit)).toMatchObject({ at: 1, remove: 2, insert: '😁' })
    const buffer = alone(now)
    buffer.dispatch({ changes: { from: edit.at, to: edit.at + edit.remove, insert: edit.insert }, userEvent: 'input' })
    expect(now.text.toString()).toBe('a😁b')
    const copy = new Y.Doc()
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(now.text.doc!))
    expect(copy.getText('content').toString()).toBe('a😁b')
    // So are the second halves of these.
    expect(wholeCharacters('😀', editBetween('😀', '🨀'))).toMatchObject({ at: 0, remove: 2, insert: '🨀' })
  })

  test('thousands of edits at once are the same as one after another', () => {
    const piece = fc.record({ keep: fc.constantFrom('', '', 'x', '😀', '\n'), old: fc.constantFrom('', 'a', '😀', '😀b'), insert: fc.constantFrom('', '😁', 'yy') })
    fc.assert(
      fc.property(fc.array(piece, { maxLength: 8 }), (pieces) => {
        let text = ''
        const edits = pieces.map(({ keep, old, insert }) => {
          const at = text.length + keep.length
          text += keep + old
          return { at, remove: old.length, insert }
        })
        const [now, next] = [live(text), pieces.map(({ keep, insert }) => keep + insert).join('')]
        expect(applyEdits(text, edits.toReversed())).toBe(next)
        for (const { at, remove, insert } of wholeEdits(text, edits.toReversed())) {
          now.text.delete(at, remove)
          now.text.insert(at, insert)
        }
        expect(now.text.toString()).toBe(next)
      }),
    )
    // Two characters side by side whose halves are cut, and what is there instead.
    expect(wholeEdits('😀😀', [{ at: 3, remove: 1, insert: '\ude01' }, { at: 1, remove: 1, insert: '\ude01' }])).toEqual([{ at: 2, remove: 2, insert: '😁' }, { at: 0, remove: 2, insert: '😁' }])

    // What someone else is typing between two matches that touch stays between them.
    const mine = live('aabb')
    const theirs = new Y.Doc()
    Y.applyUpdate(theirs, Y.encodeStateAsUpdate(mine.text.doc!))
    theirs.getText('content').insert(1, '!')
    alone(mine).dispatch({ changes: [{ from: 0, to: 2, insert: 'x' }, { from: 2, to: 4, insert: 'y' }], userEvent: 'input.replace.all' })
    Y.applyUpdate(mine.text.doc!, Y.encodeStateAsUpdate(theirs))
    expect(mine.text.toString()).toBe('x!y')

    const now = live('title of a line\n'.repeat(20_000))
    const changes = Array.from({ length: 20_000 }, (_, i) => ({ from: i * 16, to: i * 16 + 5, insert: 'heading' }))
    alone(now).dispatch({ changes, userEvent: 'input.replace.all' })
    expect(now.text.toString()).toBe('heading of a line\n'.repeat(20_000))

    // Well under a second, or minutes if each edit copies the text. The shared text's own time, which varies a lot, isn't in it.
    const many = 200_000
    const edits = Array.from({ length: many }, (_, i) => ({ at: (many - 1 - i) * 16, remove: 5, insert: 'heading' }))
    const long = 'title of a line\n'.repeat(many)
    const start = performance.now()
    expect(wholeEdits(long, edits)).toHaveLength(many)
    expect(applyEdits(long, edits) === 'heading of a line\n'.repeat(many)).toBe(true)
    expect(performance.now() - start).toBeLessThan(10_000)
  })

  test('random_multibuffer', () => {
    const word = fc.constantFrom('', 'x', '\n', 'yy\nz', '\n\n', '😀')
    const part = fc.tuple(fc.nat(200), fc.nat(20))
    const which = fc.nat(2)
    const step = fc.oneof(
      { weight: 4, arbitrary: fc.record({ do: fc.constant('type' as const), at: fc.nat(300), length: fc.oneof(fc.constant(0), fc.nat(40)), insert: word }) },
      fc.record({ do: fc.constant('remote' as const), file: which, at: fc.nat(200), length: fc.nat(10), insert: word }),
      fc.record({ do: fc.constant('show' as const), file: which, parts: fc.array(part, { minLength: 1, maxLength: 3 }) }),
      fc.record({ do: fc.constant('more' as const), file: which, gap: fc.nat(3) }),
      fc.record({ do: fc.constant('before' as const), file: which, isLeft: fc.nat(3) }),
      fc.record({ do: fc.constant('fold' as const), at: fc.nat(300) }),
      fc.record({ do: fc.constant('select' as const), anchor: fc.nat(300), head: fc.nat(300) }),
      fc.record({ do: fc.constantFrom('undo' as const, 'redo' as const) }),
    )
    const start = () =>
      [0, 1, 2].map((i): BufferFile => {
        const lines = Array.from({ length: 12 }, (_, n) => `${i}-${n}`)
        const now = live(lines.join('\n') + (i === 1 ? '' : '\n'))
        return i === 0 ? { path: '0.txt', kind: 'same', now } : { path: `${i}.txt`, kind: 'changed', now, before: frozen(lines.filter((_, n) => n % 5 !== 2).join('\n')) }
      })
    const hiddenIn = (section: Section) => {
      const shown = new Set(shownLines(section, 'now').map(({ at }) => at))
      let at = 0
      return section.source!.text.split('\n').flatMap((line) => {
        const from = at
        at += line.length + 1
        return line === '' || shown.has(from) ? [] : [`${section.file.path} ${line}`]
      })
    }
    const isInOrder = (some: string[], all: string[]) => {
      let i = 0
      for (const one of all) if (one === some[i]) i++
      return i === some.length
    }

    // Not `expect`, which takes longer each time in one test.
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 25 }), (steps) => {
        let files = start()
        const buffer = new Buffer(files)
        const change = (i: number, next: (file: Extract<BufferFile, { now: unknown }>) => BufferFile) => {
          files = files.map((file, n) => (n === i && 'now' in file ? next(file) : file))
          buffer.show(files)
        }
        const within = (at: number) => at % (buffer.state.doc.length + 1)
        for (const step of steps) {
          const hidden = buffer.sections.flatMap(hiddenIn)
          if (step.do === 'type') {
            const from = within(step.at)
            buffer.type(step.insert, from, Math.min(from + step.length, buffer.state.doc.length))
            const all = files.flatMap((file) => ('now' in file ? file.now.text.toString().split('\n').map((line) => `${file.path} ${line}`) : []))
            // What isn't shown is never typed in.
            assert.ok(isInOrder(hidden, all))
          } else if (step.do === 'remote') {
            const file = files[step.file]
            const text = 'now' in file && typeof file.now.text !== 'string' ? file.now.text : null
            if (!text) continue
            const at = step.at % (text.length + 1)
            const edit = wholeCharacters(text.toString(), { at, remove: Math.min(step.length, text.length - at), insert: step.insert })
            text.doc!.transact(() => {
              if (edit.remove) text.delete(edit.at, edit.remove)
              if (edit.insert) text.insert(edit.at, edit.insert)
            }, 'remote')
          } else if (step.do === 'show') {
            change(step.file, (file) => {
              const source = file.now.text.toString()
              const parts = step.parts.map(([at, length]) => ({ from: Math.min(at, source.length), to: Math.min(at + length, source.length) }))
              return { ...file, now: showing(file.now, parts)! } as BufferFile
            })
          } else if (step.do === 'more') change(step.file, (file) => ({ ...file, now: showMore(file.now, step.gap, 1) }) as BufferFile)
          else if (step.do === 'before') {
            change(step.file, (file) => (file.kind === 'changed' ? { ...file, before: frozen(file.before.text.split('\n').filter((_, n) => n % 4 !== step.isLeft).join('\n')) } : file))
          } else if (step.do === 'fold') {
            const line = buffer.state.doc.lineAt(within(step.at))
            const fold = foldsIn(buffer.state, line.from, line.to)[0]
            if (fold) buffer.dispatch({ effects: unfoldEffect.of(fold) })
          } else if (step.do === 'select') buffer.dispatch({ selection: { anchor: within(step.anchor), head: within(step.head) } })
          else buffer.undo[step.do]()

          const built = new Buffer(files)
          assert.deepEqual(buffer.excerpts, built.excerpts)
          assert.deepEqual(buffer.numbers, built.numbers)
          assert.deepEqual(buffer.sections.map(gapsOf), built.sections.map(gapsOf))
          assert.equal(buffer.state.doc.toString(), textOf(buffer.sections))
          for (const { from, to } of foldsIn(buffer.state, 0, buffer.state.doc.length)) {
            const lines = buffer.sections.flatMap((section) => {
              let pos = section.from
              return section.lines.flatMap(({ kind, text }) => {
                const at = pos
                pos += text.length + 1
                return at >= from && at <= to ? [kind] : []
              })
            })
            assert.deepEqual(new Set(lines), new Set(['same']))
          }
        }
      }),
      { numRuns: 300 },
    )
  })
})
