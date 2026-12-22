export type TreeNode = { name: string; path: string; children?: TreeNode[] }

/** Nests file paths into folders, folders first and then by name. */
export function buildTree(paths: string[]): TreeNode[] {
  const root: TreeNode = { name: '', path: '', children: [] }
  for (const path of paths) {
    let dir = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const isFile = i === parts.length - 1
      let node = dir.children!.find((n) => n.name === name && !!n.children === !isFile)
      if (!node) {
        node = { name, path: parts.slice(0, i + 1).join('/'), children: isFile ? undefined : [] }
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

/** The paths in the order the file tree shows them. */
export function inTreeOrder(paths: string[]): string[] {
  const read = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => (n.children ? read(n.children) : [n.path]))
  return read(buildTree(paths))
}

/** The file someone means by `name`: a path from the top or from the open file's folder (only that with `./` or `../`), or the end of only one path. */
export function findByName(paths: string[], name: string, open: string | undefined): string | undefined {
  const inFolder = (folder: string) => decodeURIComponent(new URL(name.split('/').map(encodeURIComponent).join('/'), `file:///${folder}`).pathname.slice(1))
  const folder = (open ?? '').split('/').slice(0, -1).map((part) => `${encodeURIComponent(part)}/`).join('')
  const exact = (/^\.\.?\//.test(name) ? [inFolder(folder)] : [inFolder(''), inFolder(folder)]).find((path) => paths.includes(path))
  if (exact) return exact
  const ending = paths.filter((path) => path.endsWith(`/${name}`))
  return ending.length === 1 ? ending[0] : undefined
}
