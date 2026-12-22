/** A deleted file can have the name of a folder that took its place, so folders end in a slash. */
export const folderId = (path: string) => `${path}/`

export type TreeNode = { id: string; name: string; path: string; children?: TreeNode[] }

/** Nests file paths into folders, folders first and then by name. */
export function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { id: '', name: '', path: '', children: [] }
  for (const path of paths) {
    let dir = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const isFile = i === parts.length - 1
      let node = dir.children!.find((n) => n.name === name && !!n.children === !isFile)
      if (!node) {
        const path = parts.slice(0, i + 1).join('/')
        node = { id: isFile ? path : folderId(path), name, path, children: isFile ? undefined : [] }
        dir.children!.push(node)
      }
      dir = node
    })
  }
  const sort = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name))
    nodes.forEach((n) => n.children && sort(n.children))
  }
  sort(root.children!)
  return root.children!
}
