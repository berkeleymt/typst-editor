/** How two texts are compared, without a page. */
import { expect, test } from '@playwright/test'
import fc from 'fast-check'

import { compareLines, compareParts, compareWords } from '../src/lib/compare.ts'

const marked = (lines: ReturnType<typeof compareWords>['before']) => lines.map((spans) => spans.map(({ text, changed }) => (changed ? `[${text}]` : text)).join(''))

test('what was rewritten around a blank line is one change', () => {
  const old = ['= Guide', '', 'Thank you.', '', '- One', '- Two', '', 'End']
  const next = ['= Hello', '', 'Something else', '', 'More', '', 'End']
  expect(compareLines(old, next)).toMatchObject([{ fromA: 0, toA: 6, fromB: 0, toB: 5 }])
  expect(compareParts(old, next)).toHaveLength(3)
})

test('edits far apart in a long file stay apart', () => {
  const old = Array.from({ length: 5000 }, (_, i) => (i % 3 === 2 ? '' : `Line ${i} of the text`))
  const next = old.map((line, i) => (i % 90 === 0 ? `${line}!` : line))
  const changes = compareLines(old, next)
  expect(changes).toHaveLength(56)
  expect(changes.every(({ fromA, toA }) => toA - fromA === 1)).toBe(true)
})

test('a file with more different lines than there are characters keeps its edits', () => {
  const old = Array.from({ length: 70_000 }, (_, i) => `Row ${i}`)
  expect(compareLines(old, [...old])).toEqual([])
  const next = old.map((line, i) => (i === 100 || i === 20_000 ? `${line}!` : line))
  expect(compareLines(old, next)).toMatchObject([{ fromA: 100, toA: 101 }, { fromA: 20_000, toA: 20_001 }])
})

test('changed words are marked next to a line that was added', () => {
  const { before, after } = compareWords(['- Bring your ID.'], ['- Read this page.', '- Bring your student ID.'])
  expect(marked(before)).toEqual(['- Bring your ID.'])
  expect(marked(after)).toEqual(['- Read this page.', '- Bring your[ student] ID.'])
})

test('a comparison leaves nothing out', () => {
  const lines = fc.array(fc.constantFrom('', 'a', 'b', 'a b', '- c', 'é 😀'), { maxLength: 12 })
  fc.assert(
    fc.property(lines, lines, (old, next) => {
      for (const compare of [compareLines, compareParts]) {
        let [at, made] = [0, [] as string[]]
        for (const { fromA, toA, fromB, toB } of compare(old, next)) {
          expect(toA - fromA + toB - fromB).toBeGreaterThan(0)
          made = [...made, ...old.slice(at, fromA)]
          expect(made).toHaveLength(fromB)
          made.push(...next.slice(fromB, toB))
          at = toA
        }
        expect([...made, ...old.slice(at)]).toEqual(next)
      }
      if (old.length === 0 || next.length === 0) return
      const { before, after } = compareWords(old, next)
      const textOf = (lines: typeof before) => lines.map((spans) => spans.map(({ text }) => text).join(''))
      expect([textOf(before), textOf(after)]).toEqual([old, next])
    }),
    { numRuns: 2000 },
  )
})
