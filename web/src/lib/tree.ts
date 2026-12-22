export type TreeNode = { name: string; path: string; children?: TreeNode[] }

/** Nests file paths into folders, folders first and then by name. `emptyFolders` are there without a file in them. */
export function buildTree(paths: string[], emptyFolders: string[] = []): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] }
  const add = (path: string, endsInFile: boolean) => {
    let dir = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const isFile = endsInFile && i === parts.length - 1
      let node = dir.children!.find((n) => n.name === name && !!n.children === !isFile)
      if (!node) {
        node = { name, path: parts.slice(0, i + 1).join('/'), children: isFile ? undefined : [] }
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

/** Where `path` is after `from`, itself or a folder it is in, has moved to `to`. */
export const movedPath = (path: string, from: string, to: string) =>
  path === from ? to : path.startsWith(`${from}/`) ? to + path.slice(from.length) : path

/** Whether the server takes it, and a browser leaves it as it is: `a/../b` in an address turns into `b`. */
export const isValidPath = (path: string) =>
  !path.includes('\\') && path.split('/').every((part) => !['', '.', '..', '.git'].includes(part.toLowerCase()))
