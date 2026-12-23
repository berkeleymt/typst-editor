/**
 * The multibuffer's editor state with real shared texts, without a page.
 *
 * Each test has the name of the one in Zed that its case comes from, in
 * crates/multi_buffer/src/multi_buffer_tests.rs at f8d55a03a6e2e625a8e26b69aee45035e07a6e0f,
 * Copyright Zed Industries, Inc., licensed under GPL-3.0-or-later. Where ours
 * should do something else, the test says so.
 */
import { foldEffect, unfoldEffect } from '@codemirror/language'
import { expect, test } from '@playwright/test'
import * as Y from 'yjs'

import { changesIn, removedAt } from '../src/lib/buffer-edit.ts'
import { type BufferLine, linesOf } from '../src/lib/diff-buffer.ts'
import { foldsIn, posOf } from '../src/lib/multibuffer.ts'
import { offsetIn, pointIn } from '../src/lib/view.ts'
import { Buffer, frozen, live } from './support/buffer.ts'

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

test.describe('changed and removed lines', () => {
  const changed = (before: string, now: string) => {
    const shared = live(now)
    return { now: shared.text, buffer: new Buffer([{ path, kind: 'changed', before: frozen(before), now: shared, canEdit: true }]) }
  }

  test('basic_diff_hunks', () => {
    const now = live(text('ZERO', 'one', 'TWO', 'three', 'six'))
    const shown = new Buffer([{ path, kind: 'changed', before: frozen(text('one', 'two', 'three', 'four', 'five', 'six')), now }])
    const hidden = alone(now)
    expect(shown.lines).toEqual(['+ZERO', ' one', '-two', '+TWO', ' three', '-four', '-five', ' six'])
    expect(hidden.lines).toEqual([' ZERO', ' one', ' TWO', ' three', ' six', ' '])

    now.text.insert(0, 'above\n')
    expect(shown.lines).toEqual(['+above', '+ZERO', ' one', '-two', '+TWO', ' three', '-four', '-five', ' six'])
    expect(shown.numbers).toEqual([1, 2, 3, 2, 4, 5, 4, 5, 6])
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
    expect(changesIn(buffer.sections, added, added)).toEqual([{ path, from: buffer.startOf('two'), to: buffer.endOfLine('TWO'), lines: { from: 1, to: 2, old_from: 1, old_to: 2 } }])
  })

  test('diff_hunks_with_multiple_excerpts', () => {
    const [a, b] = [live(text('one', 'TWO')), live(text('1', '3'))]
    const buffer = new Buffer([
      { path, kind: 'changed', before: frozen(text('one', 'two')), now: a },
      { path: 'b.txt', kind: 'changed', before: frozen(text('1', '2', '3'), 'b.txt'), now: b },
    ])
    expect(buffer.lines).toEqual([' one', '-two', '+TWO', ' 1', '-2', ' 3'])
    expect(buffer.placeAt(buffer.startOf('TWO'))).toEqual({ path, offset: 4 })
    expect(buffer.placeAt(buffer.startOf('3'))).toEqual({ path: 'b.txt', offset: 2 })
    expect(buffer.placeAt(buffer.startOf('2'))).toBeNull()
    expect(removedAt(buffer.sections[1], buffer.startOf('2'))).toBe(2)

    buffer.type('zero\n', 0)
    expect(buffer.lines).toEqual(['+zero', ' one', '-two', '+TWO', ' 1', '-2', ' 3'])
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
    expect(buffer.lines).toEqual(['-one', '-two', '+', ' next', ' '])
    buffer.type('one\ntwo', buffer.end(path))
    expect(a.text.toString()).toBe('one\ntwo')
    expect(buffer.lines).toEqual([' one', ' two', ' next', ' '])
    buffer.undo.undo()
    expect(buffer.lines).toEqual(['-one', '-two', '+', ' next', ' '])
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
      expect(buffer.lines).toEqual([...lines.map((line) => ` ${line}`), '+new'])
    }
    buffer.dispatch({ effects: foldEffect.of(fold) })
    expect(foldsIn(buffer.state, 0, buffer.state.doc.length)).toEqual([fold])
  })

  test('editing_text_in_diff_hunks', () => {
    const { buffer, now } = changed(text('four', 'five', 'six', 'seven'), text('FOUR', 'five', 'seven'))
    const start = buffer.lines
    expect(start).toEqual(['-four', '+FOUR', ' five', '-six', ' seven'])
    buffer.type('\n', buffer.startOf('FOUR') + 2)
    expect(buffer.lines).toEqual(['-four', '+FO', '+UR', ' five', '-six', ' seven'])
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
    return linesOf({ path, kind: 'changed', before: frozen(before), now: frozen(now) }).filter(({ kind }) => kind !== 'same').map(marked)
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
      ['removed'],
      ['added', 'BBB'],
      ['added'],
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
