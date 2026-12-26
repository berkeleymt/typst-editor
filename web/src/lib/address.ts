import { type FileRef, isSameFile, type Locate } from './file-ids'

/** The id of a commit that is finished, in full. */
export type FinishedId = string & { readonly finished: unique symbol }
/** `now` is the open commit: the files as they are being edited, or the default branch's to someone who isn't editing. */
export type CommitId = 'now' | FinishedId

/** Text to look for, within one line. */
export type Words = { words: string; matchCase: boolean; wholeWord: boolean }

export type Show = ({ kind: 'file' } & FileRef) | { kind: 'changes' } | ({ kind: 'search' } & Words)

/** What a tab shows: a commit, and which part of it. The page's address says the same. */
export type Address = { commit: CommitId; show: Show }

/** How an address is written after the `?`. A file is the path before it. */
export type AddressSearch = { changes?: ''; search?: string; case?: ''; word?: ''; commit?: FinishedId }

export const fileIn = (commit: CommitId, path: string): Address => ({ commit, show: { kind: 'file', path } })
export const changesOf = (commit: CommitId): Address => ({ commit, show: { kind: 'changes' } })
export const searchOf = (commit: CommitId, { words, matchCase, wholeWord }: Words): Address => ({ commit, show: { kind: 'search', words: words.trim(), matchCase, wholeWord } })

/** Null when nothing is open. */
export function readAddress(path: string | undefined, { changes, search, case: matchCase, word, commit = 'now' as CommitId }: Omit<AddressSearch, 'commit'> & { commit?: CommitId }): Address | null {
  if (search?.trim()) return searchOf(commit, { words: search, matchCase: matchCase !== undefined, wholeWord: word !== undefined })
  if (changes === undefined && path) return fileIn(commit, path)
  // A commit by itself is what it changed.
  return changes !== undefined || commit !== 'now' ? changesOf(commit) : null
}

export function writeAddress(address: Address | null): { path?: string; search: AddressSearch } {
  if (!address) return { search: {} }
  const { commit, show } = address
  return {
    path: show.kind === 'file' ? show.path : undefined,
    search: {
      changes: show.kind === 'changes' ? '' : undefined,
      ...(show.kind === 'search' && { search: show.words, case: show.matchCase ? '' : undefined, word: show.wholeWord ? '' : undefined }),
      commit: commit === 'now' ? undefined : commit,
    },
  }
}

/** The same for two addresses only if they are the same, whatever a file is called. */
export const keyOf = (address: Address | null) => (address?.show.kind === 'file' && address.show.id) || JSON.stringify(writeAddress(address))
export function isSameAddress(a: Address | null, b: Address | null) {
  if (a?.show.kind === 'file' && b?.show.kind === 'file') return a.commit === b.commit && isSameFile(a.show, b.show)
  return keyOf(a) === keyOf(b)
}

/** The same with the file's name as it is now. Finished commits keep the names they have. */
export function locatedAt(address: Address, locate: Locate): Address {
  const { commit, show } = address
  if (commit !== 'now' || show.kind !== 'file') return address
  const now = locate(show)
  return now === show ? address : { commit, show: now }
}
