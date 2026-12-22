/**
 * Two or three people doing random things in random order, over and over with other seeds.
 *
 * - `pnpm e2e random` plays the few seeds that CI does.
 * - `E2E_RUNS=50 pnpm e2e random` plays that many new ones.
 * - `E2E_SEED=123 pnpm e2e random` plays one again; with `E2E_SHRINK=1` it then
 *   looks for the shortest story that still fails, which takes a while, and
 *   prints the `E2E_PATH` that plays just that one.
 *
 * Nothing here waits for anyone's edits to arrive before the next step, so a
 * seed tells the steps but not exactly how they interleave with the network.
 */
import fc from 'fast-check'

import { type Person, test } from './support/fixtures.ts'
import { FILES, Story, story } from './support/story.ts'

const { E2E_RUNS: runs, E2E_PATH: path, E2E_SHRINK: shrink } = process.env
// Kept in the environment because every worker process loads this file again and must find the same tests.
if (runs) process.env.E2E_SEED ||= String(Date.now() % 1_000_000_000)
const first = Number(process.env.E2E_SEED)
// 120 has someone undo right after a colleague renamed the file, which lost the history.
const seeds = process.env.E2E_SEED ? Array.from({ length: Number(runs ?? 1) }, (_, i) => first + i) : [1, 2, 3, 4, 5, 120]

for (const seed of seeds) {
  test(`random editing keeps everyone's text (seed ${seed})`, async ({ startSession, server }) => {
    test.setTimeout(shrink ? 3_600_000 : 300_000)
    // The log of the last story that failed, which shrinking makes the shortest one.
    let failed: string[] = []
    let people: Person[] = []
    const result = await fc.check(
      fc.asyncProperty(story, async ({ people: count, steps }) => {
        for (const { page } of people) await page.context().close()
        const names = ['Alice', 'Bob', 'Carol'].slice(0, count)
        people = await startSession(FILES, ...names)
        const story = new Story(people, server)
        try {
          await story.play(steps)
        } catch (e) {
          failed = story.log
          throw e
        }
      }),
      { seed, path, numRuns: 1, endOnFailure: !shrink },
    )
    if (!result.failed) return
    const shrunk = shrink || path ? ` E2E_PATH=${result.counterexamplePath}` : ''
    const { message, stack } = result.errorInstance as Error
    throw new Error(
      `${message}\n\nWhat happened:\n${failed.map((line) => `  ${line}`).join('\n')}\n\n` +
        `Play it again: E2E_SEED=${seed}${shrunk} pnpm e2e random\n\n${stack}`,
    )
  })
}
