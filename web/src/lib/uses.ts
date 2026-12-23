/** Each file with the files its own source names. */
export type Uses = Record<string, string[]>

/** `through` is the file it uses that leads to the other one, when it doesn't name that one itself. */
export type User = { path: string; through?: string }

/** Every file that a change to `path` can reach, those that name it themselves first. */
export function usersOf(uses: Uses, path: string): User[] {
  const users: User[] = []
  const seen = new Set([path])
  let reached = [path]
  while (reached.length > 0) {
    const next: User[] = []
    for (const [user, used] of Object.entries(uses)) {
      const step = seen.has(user) ? undefined : used.find((p) => reached.includes(p))
      if (step) next.push({ path: user, through: step === path ? undefined : step })
    }
    next.sort((a, b) => a.path.localeCompare(b.path))
    for (const user of next) seen.add(user.path)
    users.push(...next)
    reached = next.map((user) => user.path)
  }
  return users
}

/** Of `users`, the ones nothing else uses: the documents, not the templates between. */
export function documentsAmong(uses: Uses, users: User[]) {
  const used = new Set(Object.values(uses).flat())
  return users.map((user) => user.path).filter((path) => !used.has(path))
}
