import * as stylex from '@stylexjs/stylex'
import { type MouseEvent, useMemo, useRef, useState } from 'react'
import { Button, Collection, ListLayout, type ListLayoutOptions, Rect, Tree, TreeItem, TreeItemContent, Virtualizer } from 'react-aria-components'

import { Avatar } from './avatar'
import { ChevronRight, CircleAlert, Copy, Download, FilePlus, FileText, Folder, FolderOpen, History, Image, Link, Pencil, Trash2, Undo, Upload } from './icons'
import { isMac, matches } from '../lib/commands'
import { buildTree, type TreeNode } from '../lib/tree'
import { IconButton } from './button'
import { type MenuEntry, useContextMenu } from './menu'
import { PaneHeader } from './pane'
import type { Person } from './person'
import { cls, shared } from './styles'
import { toast } from './toast'
import { color, motion, radius, text } from './tokens.stylex'

const TOP = 6

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  tree: { flexGrow: 1, minHeight: 0, paddingInline: 6 },
  rows: { height: '100%', overflow: 'auto', paddingBottom: 12 },
  tightRows: { paddingTop: TOP, scrollPaddingTop: TOP },
  row: {
    display: 'flex',
    alignItems: 'center',
    height: 28,
    borderRadius: radius.control,
    color: color.ink2,
    cursor: 'default',
    userSelect: 'none',
  },
  // Edge to edge, as in a code editor.
  tight: { height: 28, borderRadius: 0 },
  // Rows float in from the edges; the resize handle adds the rest of the gap on the right.
  bare: { borderRadius: radius.control },
  person: { display: 'grid', flexShrink: 0 },
  bareTree: { paddingInlineStart: 8, paddingInlineEnd: 2 },
  tightTree: { paddingInline: 0 },
  guide: (depth: number) => ({ position: 'absolute', insetBlock: 0, left: 13 + depth * 14, width: 1, backgroundColor: color.line }),
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed, color: color.ink, fontWeight: 500 },
  content: { position: 'relative', display: 'flex', alignItems: 'center', gap: 6, width: '100%', height: '100%', minWidth: 0, paddingRight: 8 },
  indent: (level: number, start: number) => ({ paddingLeft: start + (level - 1) * 14 }),
  chevron: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 14, height: 14, color: color.ink3 },
  chevronIcon: { transitionProperty: 'rotate', transitionDuration: motion.quick },
  open: { rotate: '90deg' },
  spacer: { width: 14, flexShrink: 0 },
  icon: { flexShrink: 0, color: color.ink3 },
  deleted: { textDecorationLine: 'line-through', color: color.ink3 },
  mark: { fontSize: text.micro, fontWeight: 600, width: 10, textAlign: 'center', flexShrink: 0 },
  inside: { width: 6, height: 6, marginInline: 2, borderRadius: radius.full, backgroundColor: color.accentText, flexShrink: 0 },
  errorInside: { backgroundColor: color.bad },
  error: { display: 'grid', flexShrink: 0, color: color.bad },
  added: { color: color.ok },
  modified: { color: color.accentText },
  removed: { color: color.bad },
  conflict: { color: color.warn },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: 24,
    paddingInline: 5,
    marginLeft: -6,
    borderRadius: radius.inner,
    backgroundColor: color.card,
    boxShadow: `0 0 0 1.5px ${color.accentText}`,
    color: color.ink,
    fontWeight: 400,
  },
})

const ROW_HEIGHT = 28

type RowOptions = ListLayoutOptions & { naming: string | null }

/** Also draws the row being named when out of sight, so its field can be scrolled to and keeps what was typed. */
class RowLayout<T> extends ListLayout<T, RowOptions> {
  private naming: string | null = null

  shouldInvalidateLayoutOptions(now: RowOptions, before: RowOptions) {
    return now.naming !== before.naming || super.shouldInvalidateLayoutOptions(now, before)
  }

  update(context: Parameters<ListLayout<T, RowOptions>['update']>[0]) {
    this.naming = context.layoutOptions?.naming ?? null
    super.update(context)
  }

  getVisibleLayoutInfos(rect: Rect) {
    const named = this.naming !== null && this.virtualizer?.collection.getItem(this.naming) ? this.getLayoutInfo(this.naming) : null
    // The list doesn't know of the space above its first row.
    const rows = super.getVisibleLayoutInfos(new Rect(rect.x, rect.y - TOP, rect.width, rect.height + TOP))
    return named && !rows.some((row) => row.key === named.key) ? [...rows, named] : rows
  }
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict'
const marks = {
  added: { letter: 'A', name: 'added', style: styles.added },
  modified: { letter: 'M', name: 'changed', style: styles.modified },
  deleted: { letter: 'D', name: 'deleted', style: styles.removed },
  renamed: { letter: 'R', name: 'renamed', style: styles.modified },
  conflict: { letter: '!', name: 'also changed on the main branch', style: styles.conflict },
}

const RENAME_KEYS = 'f2'
const DELETE_KEYS = isMac ? 'mod+backspace' : 'delete'

const NEW = '\0new'
type Naming = { kind: 'new'; dir: string } | { kind: 'rename' | 'move'; path: string }

type Props = {
  title: string
  files: string[]
  selected?: string
  changes?: Map<string, ChangeKind>
  /** The old name of each renamed file. */
  renames?: Map<string, string>
  /** Files with errors in them. */
  errors?: Set<string>
  /** Who has each file open. */
  people?: Map<string, Person[]>
  canEdit: boolean
  /** Low rows with a line down each open folder. */
  tight?: boolean
  /** Straight on the window, with no line under the title until the list is scrolled. */
  bare?: boolean
  onSelect: (path: string) => void
  /** The mouse is over this file now, or over none. */
  onPoint?: (path: string | null) => void
  /** A file was double-clicked. */
  onKeep?: (path: string) => void
  onCreate: (path: string) => void
  onRename: (from: string, to: string) => void
  onDuplicate?: (path: string) => void
  onDownload?: (path: string) => void
  onHistory?: (path: string, isFolder: boolean) => void
  onDelete: (path: string) => void
  onDiscard?: (path: string) => void
  onUpload: (dir: string, files: File[]) => void
}

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf('/')))
const pathAt = (target: EventTarget) => (target as Element).closest<HTMLElement>('[data-key]')?.dataset.key ?? ''

async function copyPath(path: string) {
  try {
    await navigator.clipboard.writeText(path)
    toast({ tone: 'ok', title: 'Path copied', detail: path })
  } catch {
    toast({ tone: 'bad', title: "Couldn't copy the path", detail: "The browser didn't allow it." })
  }
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

function foldersIn(nodes: TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.children ? [n.path, ...foldersIn(n.children)] : []))
}

function withNew(nodes: TreeNode[], dir: string, at = ''): TreeNode[] {
  const mapped = nodes.map((n) => (n.children ? { ...n, children: withNew(n.children, dir, n.path) } : n))
  return at === dir ? [{ id: NEW, name: '', path: NEW }, ...mapped] : mapped
}

export function FileTree({ title, files, selected, changes, renames, errors, people, canEdit, tight, bare, onSelect, onPoint, onKeep, onCreate, onRename, onDuplicate, onDownload, onHistory, onDelete, onDiscard, onUpload }: Props) {
  const [naming, setNaming] = useState<Naming | null>(null)
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [scrolled, setScrolled] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const uploadDir = useRef('')
  const pointed = useRef<string | null>(null)
  const context = useContextMenu('File actions')

  // A folder clicked since the open file last changed: where new files go.
  const [clicked, setClicked] = useState<{ folder: string; file?: string } | null>(null)

  const base = useMemo(() => buildTree(files), [files])
  const folders = useMemo(() => foldersIn(base), [base])
  const beingNamed = naming && (naming.kind === 'new' ? NEW : naming.path)
  const layoutOptions = useMemo(() => ({ rowSize: ROW_HEIGHT, naming: beingNamed }), [beingNamed])
  // The tree reads again only the rows whose object is new, so these must stay the same between renders.
  const nodes = useMemo(() => (naming?.kind === 'new' ? withNew(base, naming.dir) : base), [base, naming])
  const folder = clicked && clicked.file === selected && folders.includes(clicked.folder) ? clicked.folder : null
  // The open file's folder is gone once its last file is.
  const beside = selected ? parentOf(selected) : ''
  const target = folder ?? (folders.includes(beside) ? beside : '')
  const expanded = folders.filter((path) => !closed.has(path))

  function point(path: string | null) {
    if (path === pointed.current) return
    pointed.current = path
    onPoint?.(path !== null && files.includes(path) ? path : null)
  }

  function toggle(path: string) {
    setClosed((old) => {
      const next = new Set(old)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function startNew(dir: string) {
    setClosed((old) => new Set([...old].filter((path) => path !== dir && !dir.startsWith(`${path}/`))))
    setNaming({ kind: 'new', dir })
  }

  function startUpload(dir: string) {
    uploadDir.current = dir
    picker.current?.click()
  }

  const isTaken = (path: string) =>
    files.some((other) => (other === path || other.startsWith(`${path}/`)) && changes?.get(other) !== 'deleted')

  function finish(value: string) {
    const name = value.trim().replace(/^\/+|\/+$/g, '')
    setNaming(null)
    if (!name || !naming) return
    const from = naming.kind === 'new' ? null : naming.path
    const to = naming.kind === 'move' ? name : join(naming.kind === 'new' ? naming.dir : parentOf(naming.path), name)
    if (to === from) return
    if (from !== null && to.startsWith(`${from}/`)) return void toast({ tone: 'bad', title: `${from} can't go inside itself` })
    if (isTaken(to)) return void toast({ tone: 'bad', title: `${to} already exists`, detail: 'Pick another name.' })
    if (from === null) onCreate(to)
    else onRename(from, to)
  }

  function openMenu(event: MouseEvent) {
    const path = pathAt(event.target)
    if (path === NEW || (!path && !canEdit)) return
    const isFile = files.includes(path)
    const isGone = !isTaken(path)
    const dir = isFile ? parentOf(path) : path
    const groups: MenuEntry[][] = [[], [], [], []]
    const [edit, take, add, remove] = groups
    if (canEdit && path && !isGone) {
      edit.push({ label: 'Rename', icon: <Pencil size={14} />, keys: RENAME_KEYS, run: () => setNaming({ kind: 'rename', path }) })
      if (isFile && onDuplicate) edit.push({ label: 'Duplicate', icon: <Copy size={14} />, run: () => onDuplicate(path) })
      edit.push({ label: 'Move', icon: <Folder size={14} />, run: () => setNaming({ kind: 'move', path }) })
    }
    if (canEdit && isFile && onDiscard && changes?.has(path)) {
      edit.push({ label: 'Discard changes', icon: <Undo size={14} />, danger: true, run: () => onDiscard(path) })
    }
    if (path) {
      take.push({ label: 'Copy path', icon: <Link size={14} />, run: () => void copyPath(path) })
      if (isFile && !isGone && onDownload) take.push({ label: 'Download', icon: <Download size={14} />, run: () => onDownload(path) })
      if (onHistory) take.push({ label: isFile ? 'File history' : 'Folder history', icon: <History size={14} />, run: () => onHistory(path, !isFile) })
    }
    if (canEdit) {
      add.push(
        { label: 'New file', icon: <FilePlus size={14} />, run: () => startNew(dir) },
        { label: 'Upload files', icon: <Upload size={14} />, run: () => startUpload(dir) },
      )
      if (isFile && !isGone) remove.push({ label: 'Delete', icon: <Trash2 size={14} />, keys: DELETE_KEYS, danger: true, run: () => onDelete(path) })
    }
    const entries = groups.filter((group) => group.length > 0).flatMap((group, i) => (i > 0 ? ['separator' as const, ...group] : group))
    context.show(event, entries)
  }

  const nameField = (initial: string) => (
    <input
      // The field appears because the person asked to type a name.
      autoFocus
      defaultValue={initial}
      aria-label={naming?.kind === 'move' ? 'New path' : naming?.kind === 'rename' ? 'New name' : 'File name'}
      placeholder="name.typ"
      onFocus={(e) => {
        // The list places its rows after this, so the browser can't scroll to the field yet.
        const field = e.target
        requestAnimationFrame(() => field.scrollIntoView({ block: 'nearest' }))
        if (naming?.kind === 'move') return e.target.setSelectionRange(0, parentOf(initial).length)
        // Select the name without its ending, which rarely changes.
        const dot = initial.lastIndexOf('.')
        e.target.setSelectionRange(0, dot > 0 ? dot : initial.length)
      }}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => finish(e.target.value)}
      {...stylex.props(styles.input)}
    />
  )

  const item = (node: TreeNode) => {
    const change = changes?.get(node.path)
    const changeName = change && (renames?.has(node.path) ? `${marks[change].name} from ${renames.get(node.path)}` : marks[change].name)
    const here = people?.get(node.path) ?? []
    const isNaming = node.path === NEW || (naming !== null && naming.kind !== 'new' && naming.path === node.path)
    const changedInside = node.children && changes && [...changes.keys()].some((path) => path.startsWith(`${node.path}/`))
    const errorInside = node.children && errors && [...errors].some((path) => path.startsWith(`${node.path}/`))
    return (
      <TreeItem
        key={node.path}
        id={node.path}
        textValue={node.name || 'New file'}
        className={(s) =>
          cls(styles.row, tight && styles.tight, bare && styles.bare, s.isHovered && styles.hovered, s.isSelected && styles.selected, s.isFocusVisible && shared.focusRow)
        }
      >
        <TreeItemContent>
          {({ level, isExpanded }) => {
            const Icon = node.children ? (isExpanded ? FolderOpen : Folder) : /\.(png|jpe?g|svg|gif|webp|pdf)$/i.test(node.name) ? Image : FileText
            return (
              <div {...stylex.props(styles.content, styles.indent(level, tight ? 6 : 4))}>
                {tight && Array.from({ length: level - 1 }, (_, depth) => <span key={depth} {...stylex.props(styles.guide(depth))} />)}
                {node.children ? (
                  <Button slot="chevron" className={cls(styles.chevron)}>
                    <ChevronRight size={12} {...stylex.props(styles.chevronIcon, isExpanded && styles.open)} />
                  </Button>
                ) : (
                  <span {...stylex.props(styles.spacer)} />
                )}
                <Icon size={15} {...stylex.props(styles.icon)} />
                {isNaming ? (
                  nameField(naming?.kind === 'move' ? node.path : node.name)
                ) : (
                  <span {...stylex.props(shared.truncate, shared.grow, change === 'deleted' && styles.deleted)}>{node.name}</span>
                )}
                {here.map((p) => (
                  <span key={p.id} title={`${p.name} has this file open`} {...stylex.props(styles.person)}>
                    <Avatar person={p} size={17} />
                  </span>
                ))}
                {errors?.has(node.path) && (
                  <span role="img" aria-label="Has errors" title="Has errors" {...stylex.props(styles.error)}>
                    <CircleAlert size={14} />
                  </span>
                )}
                {change && (
                  <span role="img" aria-label={changeName} title={changeName} {...stylex.props(styles.mark, marks[change].style)}>
                    {marks[change].letter}
                  </span>
                )}
                {errorInside && !isExpanded && <span role="img" aria-label="Has errors" {...stylex.props(styles.inside, styles.errorInside)} />}
                {changedInside && !isExpanded && <span role="img" aria-label="Has changes" {...stylex.props(styles.inside)} />}
              </div>
            )
          }}
        </TreeItemContent>
        {node.children && <Collection items={node.children}>{item}</Collection>}
      </TreeItem>
    )
  }

  return (
    <div {...stylex.props(styles.root)}>
      <PaneHeader title={title} flush={tight} bare={bare} scrolled={scrolled}>
        {canEdit && (
          <>
            <IconButton label="New file" size="sm" onPress={() => startNew(target)}>
              <FilePlus size={15} />
            </IconButton>
            <IconButton label="Upload files" size="sm" onPress={() => startUpload(target)}>
              <Upload size={15} />
            </IconButton>
          </>
        )}
      </PaneHeader>
      <div
        {...stylex.props(styles.tree, tight && styles.tightTree, bare && styles.bareTree)}
        onContextMenu={openMenu}
        onPointerOver={(e) => point(pathAt(e.target) || null)}
        onPointerLeave={() => point(null)}
        onDoubleClick={(e) => {
          const path = pathAt(e.target)
          if ( files.includes(path)) onKeep?.(path)
        }}
        onKeyDownCapture={(e) => {
          if (!(e.target instanceof HTMLInputElement)) {
            const path = pathAt(e.target)
            if (!canEdit || !path || !isTaken(path)) return
            if (matches(e, RENAME_KEYS)) setNaming({ kind: 'rename', path })
            else if (matches(e, DELETE_KEYS) && files.includes(path)) onDelete(path)
            else return
            e.preventDefault()
            e.stopPropagation()
            return
          }
          // Caught here, before the tree takes arrows, space and letters as moves.
          e.stopPropagation()
          // Enter and Escape belong to the input method while it is composing.
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            // The new file opens at once, and this key press would type into it.
            e.preventDefault()
            finish(e.target.value)
          }
          if (e.key === 'Escape') setNaming(null)
        }}
      >
        {/* Only the rows in sight exist: drawing all of a big workspace takes seconds, and every click does it. */}
        <Virtualizer layout={RowLayout} layoutOptions={layoutOptions}>
          <Tree
            aria-label={title}
            className={cls(styles.rows, tight && styles.tightRows)}
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
            items={nodes}
            dependencies={[files, changes, renames, errors, people, naming]}
            selectionMode="single"
            selectedKeys={folder !== null ? [folder] : selected ? [selected] : []}
            onSelectionChange={(keys) => {
              // Pressing the selected row again reports nothing selected.
              const path = ([...keys] as string[])[0] ?? folder ?? selected
              if (!path || path === NEW) return
              if (folders.includes(path)) {
                setClicked({ folder: path, file: selected })
                toggle(path)
              } else {
                setClicked(null)
                onSelect(path)
              }
            }}
            expandedKeys={expanded}
            onExpandedChange={(keys) => setClosed(new Set(folders.filter((path) => !keys.has(path))))}
          >
            {item}
          </Tree>
        </Virtualizer>
      </div>
      {context.menu}
      <input
        ref={picker}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          onUpload(uploadDir.current, [...(e.target.files ?? [])])
          e.target.value = ''
        }}
      />
    </div>
  )
}
