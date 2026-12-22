/** A deleted file can have the name of a folder that took its place, so folders end in a slash. */
export const folderId = (path: string) => `${path}/`

export type TreeNode = { id: string; name: string; path: string; children?: TreeNode[] }

/** Nests file paths into folders, folders first and then by name. `emptyFolders` are there without a file in them. */
export function buildTree(paths: string[], emptyFolders: string[] = []): TreeNode[] {
  const root: TreeNode = { id: '', name: '', path: '', children: [] }
  const add = (path: string, endsInFile: boolean) => {
    let dir = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const isFile = endsInFile && i === parts.length - 1
      let node = dir.children!.find((n) => n.name === name && !!n.children === !isFile)
      if (!node) {
        const path = parts.slice(0, i + 1).join('/')
        node = { id: isFile ? path : folderId(path), name, path, children: isFile ? undefined : [] }
        dir.children!.push(node)
      }
      dir = node
    })
  }
  for (const path of paths) add(path, true)
  for (const path of emptyFolders) add(path, false)
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name))
    nodes.forEach((n) => n.children && sort(n.children))
  }
  sort(root.children!)
  return root.children!
}

/** The paths in the order the file tree shows them. */
export function inTreeOrder(paths: string[]): string[] {
  const read = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => (n.children ? read(n.children) : [n.path]))
  return read(buildTree(paths))
}

/** Where `path` is after `from`, itself or a folder it is in, has moved to `to`. */
export const movedPath = (path: string, from: string, to: string) =>
  path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path

/** Whether the server takes it, and a browser leaves it as it is: `a/../b` in an address turns into `b`. */
export const isValidPath = (path: string) =>
  !path.includes('\\') && path.split('/').every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase()))

/** The file someone means by `name`: a path from the top or from the open file's folder (only that with `./` or `../`), or the end of only one path. */
export function findByName(paths: string[], name: string, open: string | undefined): string | undefined {
  const inFolder = (folder: string) => decodeURIComponent(new URL(name.split('/').map(encodeURIComponent).join('/'), `file:///${folder}`).pathname.slice(1))
  const folder = (open ?? '').split('/').slice(0, -1).map((part) => `${encodeURIComponent(part)}/`).join('')
  const exact = (/^\.\.?\//.test(name) ? [inFolder(folder)] : [inFolder(''), inFolder(folder)]).find((path) => paths.includes(path))
  if (exact) return exact
  const ending = paths.filter((path) => path.endsWith(`/${name}`))
  return ending.length === 1 ? ending[0] : undefined
}
