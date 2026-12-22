import { ChevronDown, ChevronRight, FilePlus, Pencil, Trash2, Upload } from 'lucide-react'
import { type KeyboardEvent, useMemo, useRef, useState } from 'react'

import type { ChangedFile, FileEntry } from '@/lib/api'
import { cn } from '@/lib/utils'

type Node = { name: string; path: string; children?: Node[] }

function buildTree(files: FileEntry[]): Node[] {
  const root: Node = { name: '', path: '', children: [] }
  for (const { path } of files) {
    let dir = root
    const parts = path.split('/')
    parts.forEach((name, i) => {
      const nodePath = parts.slice(0, i + 1).join('/')
      const isFile = i === parts.length - 1
      let node = dir.children!.find((n) => n.name === name && !!n.children === !isFile)
      if (!node) {
        node = { name, path: nodePath, children: isFile ? undefined : [] }
        dir.children!.push(node)
      }
      dir = node
    })
  }
  const sort = (nodes: Node[]) => {
    // Folders first, then by name.
    nodes.sort((a, b) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name))
    nodes.forEach((n) => n.children && sort(n.children))
  }
  sort(root.children!)
  return root.children!
}

type Pending = { kind: 'new'; dir: string } | { kind: 'rename'; path: string }

type Props = {
  files: FileEntry[]
  changes: ChangedFile[]
  selected?: string
  canEdit: boolean
  onSelect: (path: string) => void
  onCreate: (path: string) => void
  onRename: (from: string, to: string) => void
  onDelete: (path: string) => void
  onUpload: (dir: string, files: File[]) => void
}

export function FileTree({ files, changes, selected, canEdit, onSelect, onCreate, onRename, onDelete, onUpload }: Props) {
  const tree = useMemo(() => buildTree(files), [files])
  const changed = useMemo(() => new Map(changes.map((c) => [c.path, c.kind])), [changes])
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [pending, setPending] = useState<Pending | null>(null)
  const upload = useRef<HTMLInputElement>(null)
  const uploadDir = useRef('')

  function toggle(path: string) {
    setCollapsed((old) => {
      const next = new Set(old)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function startNew(dir: string) {
    setCollapsed((old) => {
      const next = new Set(old)
      next.delete(dir)
      return next
    })
    setPending({ kind: 'new', dir })
  }

  function submit(value: string) {
    const name = value.trim().replace(/^\/+|\/+$/g, '')
    if (name && pending?.kind === 'new') {
      onCreate(pending.dir ? `${pending.dir}/${name}` : name)
    } else if (name && pending?.kind === 'rename' && name !== pending.path) {
      onRename(pending.path, name)
    }
    setPending(null)
  }

  const nameInput = (initial: string, depth: number) => (
    <input
      autoFocus
      defaultValue={initial}
      aria-label={pending?.kind === 'rename' ? 'New path' : 'New file name'}
      placeholder="name.typ or folder/name.typ"
      className="my-0.5 h-6 w-[calc(100%-0.5rem)] rounded border border-input bg-background px-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
      style={{ marginLeft: depth * 12 + 20 }}
      onBlur={(e) => submit(e.target.value)}
      onKeyDown={(e: KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') submit(e.currentTarget.value)
        if (e.key === 'Escape') setPending(null)
      }}
    />
  )

  const actions = (node: Node) =>
    canEdit && (
      <span className="ml-auto hidden shrink-0 items-center gap-0.5 group-hover:flex group-focus-within:flex">
        {node.children && (
          <>
            <IconButton label={`New file in ${node.path}`} onClick={() => startNew(node.path)}>
              <FilePlus />
            </IconButton>
            <IconButton
              label={`Upload to ${node.path}`}
              onClick={() => {
                uploadDir.current = node.path
                upload.current?.click()
              }}
            >
              <Upload />
            </IconButton>
          </>
        )}
        <IconButton label={`Rename or move ${node.path}`} onClick={() => setPending({ kind: 'rename', path: node.path })}>
          <Pencil />
        </IconButton>
        {!node.children && (
          <IconButton
            label={`Delete ${node.path}`}
            onClick={() => window.confirm(`Delete ${node.path}?`) && onDelete(node.path)}
          >
            <Trash2 />
          </IconButton>
        )}
      </span>
    )

  const render = (nodes: Node[], depth: number) =>
    nodes.map((node) => {
      if (pending?.kind === 'rename' && pending.path === node.path) {
        return <li key={node.path}>{nameInput(node.path, depth)}</li>
      }
      const open = !collapsed.has(node.path)
      const status = changed.get(node.path)
      return (
        <li key={node.path}>
          <div
            className={cn(
              'group flex h-7 items-center gap-1 rounded pr-1 text-sm hover:bg-accent',
              selected === node.path && 'bg-accent font-medium',
            )}
            style={{ paddingLeft: depth * 12 + 4 }}
          >
            <button
              type="button"
              className="flex min-w-0 flex-1 items-center gap-1 text-left"
              aria-expanded={node.children ? open : undefined}
              onClick={() => (node.children ? toggle(node.path) : onSelect(node.path))}
            >
              {node.children ? (
                open ? (
                  <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
                ) : (
                  <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                )
              ) : (
                <span className="w-3.5 shrink-0" />
              )}
              <span className="truncate">{node.name}</span>
              {status && (
                <span
                  className="shrink-0 text-xs font-medium text-amber-600 dark:text-amber-400"
                  title={status === 'added' ? 'New in this session' : 'Changed in this session'}
                >
                  {status === 'added' ? 'A' : 'M'}
                </span>
              )}
            </button>
            {actions(node)}
          </div>
          {node.children && open && (
            <ul>
              {pending?.kind === 'new' && pending.dir === node.path && <li>{nameInput('', depth + 1)}</li>}
              {render(node.children, depth + 1)}
            </ul>
          )}
        </li>
      )
    })

  return (
    <nav aria-label="Files" className="flex h-full flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between border-b px-3">
        <span className="text-xs font-medium text-muted-foreground">Files</span>
        {canEdit && (
          <span className="flex items-center gap-0.5">
            <IconButton label="New file" onClick={() => startNew('')}>
              <FilePlus />
            </IconButton>
            <IconButton
              label="Upload files"
              onClick={() => {
                uploadDir.current = ''
                upload.current?.click()
              }}
            >
              <Upload />
            </IconButton>
          </span>
        )}
      </div>
      <ul className="flex-1 overflow-auto p-1">
        {pending?.kind === 'new' && pending.dir === '' && <li>{nameInput('', 0)}</li>}
        {render(tree, 0)}
      </ul>
      <input
        ref={upload}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) onUpload(uploadDir.current, [...e.target.files])
          e.target.value = ''
        }}
      />
    </nav>
  )
}

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground [&_svg]:size-3.5"
    >
      {children}
    </button>
  )
}
