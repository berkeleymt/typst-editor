/**
 * People in one session doing whatever they are told, in any order, and what must be true afterwards.
 *
 * Every piece of text is one letter three times, and no two pieces share a
 * letter. So whatever ends up between what, counting letters tells which
 * pieces are still there, whole, and who wrote them.
 */
import fc from 'fast-check'

import { expect, type Person, type Session, test } from './fixtures.ts'
import type { Server } from './server.ts'

const LETTERS = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZαβγδεζηθικλμνξοπρστυφχψωБГДЖЗИЛПФЦЧШЩЫЭЮЯ']
const SIZE = 3

// Pushes from outside change the first line and people the last three, so that they never conflict.
const FIRST_LINE = 4
const LINES = 3
export const FILES = {
  'main.typ': '000\n\n\n111\n222\n333',
  'other.typ': '444\n\n\n555\n666\n777',
  'third.typ': '888\n\n\n999\n@@@\n%%%',
}

const who = fc.nat(2)
const file = fc.nat(Object.keys(FILES).length - 1)
const line = fc.nat(LINES - 1)
const does = <const T extends string>(what: T) => fc.record({ do: fc.constant(what), who, file, line })

/** One thing somebody does. Not all of its fields matter to everything; one that can't be done just then is skipped. */
const step = fc.oneof(
  { weight: 6, arbitrary: does('type') },
  { weight: 2, arbitrary: does('type together') },
  { weight: 2, arbitrary: does('delete text') },
  { weight: 3, arbitrary: does('undo') },
  { weight: 1, arbitrary: does('redo') },
  { weight: 2, arbitrary: does('switch') },
  { weight: 2, arbitrary: does('go offline') },
  { weight: 2, arbitrary: does('stall') },
  { weight: 3, arbitrary: does('reconnect') },
  { weight: 1, arbitrary: does('reload') },
  { weight: 2, arbitrary: does('rename') },
  { weight: 1, arbitrary: does('delete file') },
  { weight: 1, arbitrary: does('commit') },
  { weight: 1, arbitrary: does('push') },
  { weight: 1, arbitrary: does('crash') },
)
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never

// Unbiased, or a first run would nearly always be short.
export const story = fc.noBias(
  fc.record({ people: fc.integer({ min: 2, max: 3 }), steps: fc.array(step, { minLength: 1, maxLength: 30, size: 'max' }) }),
)

type File = {
  path: string
  deleted: boolean
  /** Its path on the default branch. */
  onMain: string
  /** It was pushed to when the session had changed it too, so the push only gets here with the next commit. */
  behind: boolean
}

type Piece = {
  letter: string
  /** Nobody, for text that was there from the start or pushed. */
  author: Writer | null
  file: File
  /** Its author was cut off when typing it and has been since, so nobody else can know of it. */
  unseen: boolean
  /** Someone deleted or undid some of it, so it need not be there. */
  gone: boolean
}

/** A way to lose the connection, and how to get it back. */
type Cut = {
  says: (name: string) => string
  lose: (person: Person) => void | Promise<void>
  regain: (person: Person) => void | Promise<void>
}

const CUTS: Record<'go offline' | 'stall', Cut> = {
  'go offline': {
    says: (name) => `${name} goes offline`,
    lose: (person) => person.goOffline(),
    regain: (person) => person.goOnline(),
  },
  stall: {
    says: (name) => `${name}'s connection stalls`,
    lose: (person) => person.network.goSilent(),
    regain: (person) => person.network.recover(),
  },
}

type Writer = {
  person: Person
  /** How they lost the connection, when they have none. */
  cutOff: Cut | null
  file: File
  /** The files opened since the page loaded, under the paths they had. */
  opened: Map<File, string>
  /** What undo has to take back next in each file, where that is known. */
  latest: Map<File, Piece>
}

const count = (text: string, letter: string) => text.split(letter).length - 1

export class Story {
  /** What happened, for people to read. */
  readonly log: string[] = []
  private readonly session: Session
  private readonly server: Server
  private readonly writers: Writer[]
  private readonly files: File[]
  private readonly pieces: Piece[] = []
  private readonly unused = [...LETTERS]
  private renames = 0

  constructor(people: Person[], server: Server) {
    this.server = server
    this.session = people[0].session
    this.files = Object.keys(FILES).map((path) => ({ path, deleted: false, onMain: path, behind: false }))
    this.writers = people.map((person) => ({
      person,
      cutOff: null,
      file: this.files[0],
      opened: new Map(),
      latest: new Map(),
    }))
    Object.values(FILES).forEach((text, i) => {
      for (const letter of new Set(text.replaceAll('\n', ''))) this.addPiece(null, this.files[i], letter)
    })
  }

  async play(steps: Step[]) {
    for (const writer of this.writers) {
      writer.person.page.setDefaultTimeout(30_000)
      await this.load(writer)
    }
    for (const step of steps) await this.take(step)
    await this.check()
  }

  private async take(step: Step) {
    const writer = this.writers[step.who % this.writers.length]
    const { person } = writer
    const { name } = person
    const line = FIRST_LINE + step.line
    const live = this.files.filter((file) => !file.deleted)
    const file = live[step.file % live.length]
    // Changes that don't come from typing need a connection.
    const canReach = !writer.cutOff

    switch (step.do) {
      case 'type':
        await this.show(writer)
        return this.type(writer, line)
      case 'type together':
        for (const w of this.writers) await this.show(w)
        await Promise.all(this.writers.map((w) => this.type(w, line)))
        return
      case 'delete text': {
        await this.show(writer)
        const length = (await person.text()).split('\n')[line - 1].length
        if (length === 0) return
        return this.did(`${name} deletes from line ${line} of ${writer.opened.get(writer.file)}`, async () => {
          writer.latest.delete(writer.file)
          const lost = await this.lost(writer, () => person.deleteLastCharacters(line, Math.min(2, length)))
          for (const piece of lost) piece.gone = true
        })
      }
      case 'undo':
      case 'redo': {
        const press = step.do
        await this.show(writer)
        return this.did(`${name} presses ${press} in ${writer.opened.get(writer.file)}`, async () => {
          const latest = writer.latest.get(writer.file)
          writer.latest.delete(writer.file)
          const lost = await this.lost(writer, () => person[press]())
          for (const piece of lost) {
            const allowed = piece.author === writer || piece.gone
            expect(allowed, `${name}'s ${press} took "${piece.letter}", which someone else wrote`).toBe(true)
          }
          if (press === 'undo' && latest && !latest.gone) {
            const letters = lost.map((piece) => piece.letter)
            expect(letters, `${name}'s undo takes back "${latest.letter}", typed last`).toContain(latest.letter)
          }
          for (const piece of lost) piece.gone = true
        })
      }
      case 'switch': {
        const choice = writer.cutOff ? [...writer.opened.keys()] : live
        const to = choice[step.file % choice.length]
        if (to === writer.file) return
        return this.show(writer, to)
      }
      case 'go offline':
      case 'stall': {
        if (writer.cutOff) return
        const cut = CUTS[step.do]
        await this.show(writer)
        // The page may not know of any newer names yet.
        for (const [file, path] of writer.opened) if (file.deleted || file.path !== path) writer.opened.delete(file)
        return this.did(cut.says(name), async () => {
          await cut.lose(person)
          writer.cutOff = cut
        })
      }
      case 'reconnect':
        return this.reconnect(writer)
      case 'reload':
        if (!canReach) return
        // It would lose the texts that couldn't be sent.
        if (this.pieces.some((piece) => piece.author === writer && piece.unseen && piece.file.deleted)) return
        await this.show(writer)
        return this.load(writer)
      case 'rename': {
        // Renaming or deleting a file that others pushed to is a conflict, which someone has to settle.
        if (!canReach || file.behind) return
        const to = `renamed-${++this.renames}.typ`
        return this.did(`${name} renames ${file.path} to ${to}`, async () => {
          await person.rename(file.path, to)
          file.path = to
        })
      }
      case 'delete file':
        if (!canReach || file.behind || live.length === 1) return
        return this.did(`${name} deletes ${file.path}`, async () => {
          await person.remove(file.path)
          file.deleted = true
          for (const piece of this.pieces) if (piece.file === file && !piece.unseen) piece.gone = true
        })
      case 'commit':
        if (!canReach) return
        return this.did(`${name} commits`, () => this.commit(writer))
      case 'push': {
        if (!canReach || file.onMain !== file.path) return
        const piece = this.addPiece(null, file)
        return this.did(`"${piece.letter}" is pushed to ${file.path}`, async () => {
          const before = this.server.read(this.session.repo, file.path)
          const [first, ...others] = before.split('\n')
          const text = [first + piece.letter.repeat(SIZE), ...others].join('\n')
          this.server.push(this.session.repo, { [file.path]: text })
          await expect.poll(() => person.savedText(file.path), 'the push arrives').not.toBe(before)
          file.behind = !(await person.savedText(file.path))!.includes(piece.letter)
        })
      }
      case 'crash':
        await this.show(writer)
        await this.did('the server crashes', () => this.server.kill())
        await this.type(writer, line)
        return this.did('the server starts again', () => this.server.start())
    }
  }

  /** What must be true once everyone is connected and done. */
  private async check() {
    for (const writer of this.writers) await this.reconnect(writer)
    for (const writer of this.writers) {
      await this.show(writer)
      await this.did(`${writer.person.name} sees "Saved"`, () => writer.person.seesSaved())
    }
    // Brings in what was pushed, too.
    await this.did(`${this.writers[0].person.name} commits`, () => this.commit(this.writers[0]))
    const texts = new Map<File, string>()
    for (const file of this.files.filter((file) => !file.deleted)) {
      for (const writer of this.writers) await this.show(writer, file)
      await this.did(`everyone has the same ${file.path}`, async () => {
        const everyone = async () => ({
          ...Object.fromEntries(
            await Promise.all(this.writers.map(async ({ person }) => [person.name, await person.text()] as const)),
          ),
          saved: (await this.writers[0].person.savedText(file.path))!,
        })
        await expect(async () => {
          const texts = await everyone()
          expect(texts).toEqual(Object.fromEntries(Object.keys(texts).map((name) => [name, texts.saved])))
        }).toPass({ timeout: 20_000 })
        texts.set(file, (await everyone()).saved)
      })
    }
    await this.did('no text is lost', async () => {
      for (const { letter, author, file, unseen, gone } of this.pieces) {
        if (gone) continue
        const by = author ? `typed by ${author.person.name}` : 'not typed by anyone here'
        const text = texts.get(file)
        if (text !== undefined) {
          expect(count(text, letter), `"${letter}" in ${file.path}, ${by}`).toBe(SIZE)
        } else if (unseen) {
          const kept = await author!.person.leftovers()
          const most = Math.max(0, ...kept.map(({ text }) => count(text, letter)))
          expect(most, `"${letter}" shown to its author after ${file.path} was deleted, ${by}`).toBe(SIZE)
        }
      }
    })
    await this.did('the commit has exactly what the session has', async () => {
      const committed = this.server.list(this.session.repo).map((path) => [path, this.server.read(this.session.repo, path)])
      expect(Object.fromEntries(committed)).toEqual(Object.fromEntries([...texts].map(([file, text]) => [file.path, text])))
    })
  }

  private did<T>(what: string, body: () => Promise<T>): Promise<T> {
    this.log.push(what)
    return test.step(what, body)
  }

  private addPiece(author: Writer | null, file: File, letter = this.unused.shift()!): Piece {
    const piece = { letter, author, file, unseen: !!author?.cutOff, gone: false }
    this.pieces.push(piece)
    return piece
  }

  private async type(writer: Writer, line: number) {
    const { person, file, opened, latest } = writer
    const piece = this.addPiece(writer, file)
    latest.set(file, piece)
    await this.did(`${person.name} types "${piece.letter}" at line ${line} of ${opened.get(file)}`, () =>
      person.typeAtEndOf(line, piece.letter.repeat(SIZE)),
    )
  }

  /** The pieces that lost letters in this person's editor while they did something. */
  private async lost({ person, file }: Writer, act: () => Promise<void>) {
    const before = await person.text()
    await act()
    const after = await person.text()
    return this.pieces.filter((p) => p.file === file && count(after, p.letter) < count(before, p.letter))
  }

  /** Has this person look at a file, by default the one they were in, wherever it is now. */
  private async show(writer: Writer, file = writer.file) {
    const { person, opened, cutOff } = writer
    if (!cutOff && file.deleted) file = this.files.find((file) => !file.deleted)!
    const path = cutOff ? opened.get(file)! : file.path
    if (file === writer.file && opened.get(file) === path) return
    await this.did(`${person.name} opens ${path}`, () => person.switchTo(path))
    writer.file = file
    opened.set(file, path)
  }

  private async load(writer: Writer) {
    const { person, file, opened, latest } = writer
    await this.did(`${person.name} loads the page with ${file.path}`, () => person.open(file.path))
    opened.clear()
    latest.clear()
    opened.set(file, file.path)
  }

  private async reconnect(writer: Writer) {
    const { person, cutOff } = writer
    if (!cutOff) return
    await this.did(`${person.name} is connected again`, async () => cutOff.regain(person))
    writer.cutOff = null
    // From here on others may see it, so it may go with the file if they delete that.
    for (const piece of this.pieces) if (piece.author === writer && !piece.file.deleted) piece.unseen = false
  }

  private async commit({ person }: Writer) {
    await person.commitIfChanged('Commit')
    for (const file of this.files) {
      file.onMain = file.path
      file.behind = false
    }
  }
}
