import type { SessionView } from './generated/SessionView'

/** A file. The same `id` is the same file whatever it is called; `path` is its name when that was last looked up. A commit's files have no ids. */
export type FileRef = { path: string; id?: string }

export const isSameFile = (a: FileRef, b: FileRef) => (a.id && b.id ? a.id === b.id : a.path === b.path)

/** The id of the file at `path`, or of the uncommitted deletion of one. */
export const idAt = ({ files, changes }: SessionView, path: string) => (files.find((f) => f.path === path) ?? changes.find((f) => f.path === path))?.id ?? undefined

export type Locate = <T extends FileRef>(file: T) => T

/**
 * Gives a file the name that it has now, and the id if it had none yet. Without
 * the edits of `session` (`isEditing`), it has the name it was committed with.
 * The same object if it has both already, so also if asked twice.
 */
export function locator(session: SessionView | undefined, isEditing: boolean): Locate {
  const [names, ids] = [new Map<string, string>(), new Map<string, string>()]
  const add = (id: string | null, path: string) => {
    if (!id || names.has(id)) return
    names.set(id, path)
    if (!ids.has(path)) ids.set(path, id)
  }
  // An added file can have the committed name of one that was renamed.
  if (!isEditing) for (const change of session?.changes ?? []) if (change.kind !== 'added') add(change.id, change.kind === 'renamed' ? change.from : change.path)
  for (const { id, path } of session?.files ?? []) add(id, path)
  for (const { id, path } of session?.changes ?? []) add(id, path)
  return (file) => {
    const known = file.id ? names.get(file.id) : undefined
    const path = known ?? file.path
    // One that is gone for good leaves its name to another.
    const id = known === undefined ? (ids.get(path) ?? file.id) : file.id
    return path === file.path && id === file.id ? file : { ...file, path, id }
  }
}

/**
 * What a commit of the files with these `ids` would have. A file at the old name
 * of a renamed one takes that one along, which can take others.
 */
export function versionOf(session: SessionView, ids: string[]) {
  const taking = session.changes.filter(({ id }) => id && ids.includes(id))
  const renamed = session.changes.filter((change) => change.kind === 'renamed')
  const isAnyNeeded = renamed.some(({ from }) => taking.some(({ path }) => path === from || path.startsWith(`${from}/`) || from.startsWith(`${path}/`)))
  const included = new Set<string | null>([...ids, ...(isAnyNeeded ? renamed.map(({ id }) => id) : [])])
  const isIncluded = (f: { id: string | null }) => included.has(f.id)
  return [session.base_commit, session.files.filter(isIncluded).map((f) => f.blob), session.changes.filter(isIncluded)]
}

const isId = (text: string | undefined) => !!text && /^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(text)

/** What `writeFileRef` saved. Before files had ids, earlier names could follow the path instead. */
export function readFileRef(storage: Storage, key: string): FileRef | null {
  const [path, id] = storage.getItem(key)?.split('\n') ?? []
  return path ? { path, id: isId(id) ? id : undefined } : null
}

export function writeFileRef(storage: Storage, key: string, file: FileRef | null) {
  if (file) storage.setItem(key, [file.path, file.id].filter(Boolean).join('\n'))
  else storage.removeItem(key)
}
