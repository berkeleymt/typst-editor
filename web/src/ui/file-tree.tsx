import * as stylex from '@stylexjs/stylex'
import { type MouseEvent, type ReactNode, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { Button, Collection, type DropTarget, ListLayout, type ListLayoutOptions, Rect, Tree, TreeItem, TreeItemContent, useDragAndDrop, Virtualizer } from 'react-aria-components'

import { AvatarStack } from './avatar'
import { ArrowUpRight, ChevronRight, CircleAlert, Copy, Download, FileIcon, FilePlus, Folder, FolderIcon, FolderPlus, Grip, History, Image, Link, Pencil, Trash2, Undo, Upload } from './icons'
import { isMac, matches } from '../lib/commands'
import { nameOf, parentOf } from '../lib/paths'
import { buildTree, folderId, isValidPath, movedPath, type TreeNode } from '../lib/tree'
import { IMAGE } from '../lsp/files'
import { IconButton } from './button'
import { Checkbox } from './choice'
import { RowLink } from './link'
import { type MenuEntry, useContextMenu } from './menu'
import { PaneHeader } from './pane'
import type { Person } from './person'
import { cls, shared } from './styles'
import { toast } from './toast'
import { color, motion, radius, text } from './tokens.stylex'

const TOP = 6

const listOf = new Intl.ListFormat('en')

const styles = stylex.create({
  root: { display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 },
  tree: { display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, paddingInline: 6 },
  rows: { flexGrow: 1, minHeight: 0, overflow: 'auto', paddingBottom: 12 },
  bareRows: { paddingTop: TOP, scrollPaddingTop: TOP },
  // The header is taller than its text, which is space enough.
  underTitle: { paddingTop: 0, scrollPaddingTop: 0 },
  row: {
    display: 'flex',
    alignItems: 'center',
    height: 28,
    borderRadius: radius.control,
    color: color.ink2,
    cursor: 'default',
    userSelect: 'none',
  },
  people: { display: 'grid', flexShrink: 0 },
  bareTree: { paddingInline: 8 },
  guide: (depth: number, start: number) => ({ position: 'absolute', insetBlock: 0, left: start + 7 + depth * 14, width: 1, backgroundColor: color.line }),
  hovered: { backgroundColor: color.hover },
  selected: { backgroundColor: color.pressed, color: color.ink, fontWeight: 500 },
  /** Where the dragged row would go: a folder with all that is in it, or everything. */
  dropRow: { borderRadius: 0, backgroundColor: color.hover, color: color.ink },
  dropTop: { backgroundColor: color.hover },
  dragged: { opacity: 0.5 },
  preview: { display: 'flex', alignItems: 'center', gap: 6, height: 26, maxWidth: 240, paddingInline: 8, borderRadius: radius.control, borderWidth: 1, borderStyle: 'solid', borderColor: color.line, backgroundColor: color.card, color: color.ink },
  // For the keyboard and screen readers. The mouse drags the row itself.
  dragButton: { position: 'absolute', left: 0, display: 'grid', color: color.ink3, opacity: { default: 0, ':focus-visible': 1 }, pointerEvents: 'none' },
  /** The row whose menu is open, which may not be the selected one. */
  menuOpen: { outline: `1.5px solid ${color.ink3}`, outlineOffset: -1.5 },
  content: { position: 'relative', display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, height: '100%', minWidth: 0, paddingRight: 8 },
  indent: (level: number, start: number) => ({ paddingLeft: start + (level - 1) * 14 }),
  chevron: { display: 'grid', placeItems: 'center', flexShrink: 0, width: 14, height: 14, color: color.ink3 },
  chevronIcon: { transitionProperty: 'rotate', transitionDuration: motion.quick },
  open: { rotate: '90deg' },
  spacer: { width: 14, flexShrink: 0 },
  icon: { flexShrink: 0, color: color.ink3 },
  // Bold is wider, and there is little room for the name here.
  selectedTicked: { fontWeight: 400 },
  ticked: { paddingRight: 6 },
  // As much room as there is goes to the name.
  tickedMark: { marginLeft: -3 },
  tick: { display: 'grid', placeItems: 'center', width: 14, height: 14, marginRight: 4, flexShrink: 0 },
  deleted: { textDecorationLine: 'line-through', color: color.ink3 },
  mark: { fontSize: text.micro, fontWeight: 600, width: 10, textAlign: 'center', flexShrink: 0 },
  inside: { width: 6, height: 6, marginInline: 2, borderRadius: radius.full, backgroundColor: color.diffEdited, flexShrink: 0 },
  errorInside: { backgroundColor: color.bad },
  error: { display: 'grid', flexShrink: 0, color: color.bad },
  added: { color: color.ok },
  modified: { color: color.changed },
  renamed: { color: color.accentText },
  removed: { color: color.bad },
  conflict: { color: color.warn },
  input: {
    flexGrow: 1,
    minWidth: 0,
    height: 24,
    paddingInline: 5,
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

  // Places every row, not only those in sight: End can't reach a row whose place is from before a folder above it opened.
  protected layoutIfNeeded() {
    super.layoutIfNeeded(new Rect(0, 0, Infinity, Infinity))
  }

  getVisibleLayoutInfos(rect: Rect) {
    const named = this.naming !== null && this.virtualizer?.collection.getItem(this.naming) ? this.getLayoutInfo(this.naming) : null
    // The list doesn't know of the space above its first row.
    const rows = super.getVisibleLayoutInfos(new Rect(rect.x, rect.y - TOP, rect.width, rect.height + TOP))
    return named && !rows.some((row) => row.key === named.key) ? [...rows, named] : rows
  }
}

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict'
/** How each is told, in the tree and on the tabs. */
export const marks = {
  added: { letter: 'A', name: 'added', style: styles.added },
  modified: { letter: 'M', name: 'changed', style: styles.modified },
  deleted: { letter: 'D', name: 'deleted', style: styles.removed },
  renamed: { letter: 'R', name: 'renamed', style: styles.renamed },
  conflict: { letter: '!', name: 'has a conflict', style: styles.conflict },
}

/** Checkboxes on the files, and on folders for all the files in them. */
export type Ticks = {
  ticked: Set<string>
  disabled: Set<string>
  onChange: (paths: string[], isTicked: boolean) => void
}

const RENAME_KEYS = 'f2'
const DELETE_KEYS = isMac ? 'mod+backspace' : 'delete'

const NEW = '\0new'
const DRAG_TYPE = 'application/x-typst-editor-path'
/** How near the edge of the list React Aria scrolls it. */
const SCROLL_EDGE = 20
const fieldNames = { new: 'File name', 'new-folder': 'Folder name', rename: 'New name', move: 'New path' }

/** `id` is that of the row with the field. */
type Naming = { id: string } & ({ kind: 'new' | 'new-folder'; dir: string } | { kind: 'rename' | 'move'; path: string })

type Props = {
  /** Names the tree, and heads it unless there is a `heading`. */
  title: string
  heading?: ReactNode
  /** At the right of the header. */
  actions?: ReactNode
  files: string[]
  selected?: string
  changes?: Map<string, ChangeKind>
  /** The old name of each renamed file. */
  renames?: Map<string, string>
  /** Files with errors in them. */
  errors?: Set<string>
  /** Who has each file open. */
  people?: Map<string, Person[]>
  ticks?: Ticks
  /** What the end of a file's row shows instead of only the letter of its change. */
  details?: (path: string, letter: ReactNode) => ReactNode
  /** Shown when the pointer rests on a file. */
  notes?: Map<string, string>
  canEdit?: boolean
  /** Where this browser remembers the open folders. */
  storageKey?: string
  /** The file whose folders were last opened for it, so that they aren't again when the tree comes back. */
  lastRevealed?: string
  onReveal?: (path?: string) => void
  /** Folders are open until closed, instead of the other way around. */
  startOpen?: boolean
  /** The title lines up with the open files beside it, instead of having no line until the list is scrolled. */
  flush?: boolean
  /** More room around the rows, with a line down each open folder. */
  bare?: boolean
  /** Goes to this file's row, then calls `onWent`. */
  goTo?: string | null
  onWent?: () => void
  onSelect: (path: string) => void
  /** The address of each file. */
  hrefOf?: (path: string) => string
  /** The mouse is over this file now, or over none. */
  onPoint?: (path: string | null) => void
  /** A file was double-clicked. */
  onKeep?: (path: string) => void
  onCreate?: (path: string) => void
  /** Says whether it worked, if it can. */
  onRename?: (from: string, to: string) => void | Promise<boolean>
  onDuplicate?: (path: string) => void
  onDownload?: (path: string) => void
  onHistory?: (path: string, isFolder: boolean) => void
  onDelete?: (path: string) => void
  onDiscard?: (path: string) => void
  onUpload?: (dir: string, files: File[]) => void
  /** Folders with no file in them yet. */
  emptyFolders?: string[]
  onCreateFolder?: (path: string) => void
  /** Puts an image in the open document, whose name is `name`. */
  insertImage?: { name: string; run: (path: string) => void }
}

const none: string[] = []

const idAt = (target: EventTarget) => (target as Element).closest<HTMLElement>('[data-key]')?.dataset.key ?? ''

async function copy(what: 'path' | 'link', text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast({ tone: 'ok', title: what === 'path' ? 'Path copied' : 'Link copied', detail: text })
  } catch {
    toast({ tone: 'bad', title: `Couldn't copy the ${what}`, detail: "The browser didn't allow it." })
  }
}

const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)
/** Whether `path` is `at`, or in a folder there. With a slash after both, `a/b` is in `a/b` and `a/bc` isn't. */
const isWithin = (path: string, at: string) => `${path}/`.startsWith(`${at}/`)

/** The folders a path is in, outermost first. */
const foldersTo = (path: string) => path.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'))

const storedFolders = (key?: string) => new Set((key && localStorage.getItem(key)?.split('\n')) || [])

const pathOf = (id: string) => id.replace(/\/$/, '')

function foldersIn(nodes: TreeNode[]): string[] {
  return nodes.flatMap((n) => (n.children ? [n.path, ...foldersIn(n.children)] : []))
}

function rowsShown(nodes: TreeNode[], open: Set<string>): string[] {
  return nodes.flatMap((n) => [n.path, ...(n.children && open.has(n.path) ? rowsShown(n.children, open) : [])])
}

function withNew(nodes: TreeNode[], dir: string, id: string, at = ''): TreeNode[] {
  const mapped = nodes.map((n) => (n.children ? { ...n, children: withNew(n.children, dir, id, n.path) } : n))
  return at === dir ? [{ id, name: '', path: NEW, children: id === NEW ? undefined : [] }, ...mapped] : mapped
}

function nameOfChange(change: ChangeKind, { name }: TreeNode, from?: string) {
  if (!from) return marks[change].name
  const isMove = change === 'renamed' && nameOf(from) === name
  return `${isMove ? 'moved' : marks[change].name} from ${from}`
}

export function FileTree({ title, heading, actions, files, selected, changes, renames, errors, people, ticks, details, notes, canEdit, storageKey, lastRevealed, onReveal, startOpen = false, flush, bare, goTo, onWent, onSelect, hrefOf, onPoint, onKeep, onCreate, onRename, onDuplicate, onDownload, onHistory, onDelete, onDiscard, onUpload, emptyFolders = none, onCreateFolder, insertImage }: Props) {
  const [naming, setNaming] = useState<Naming | null>(null)
  // With checkboxes, the arrows are in line with the title.
  const start = ticks ? 1 : bare ? 6 : 4
  // The folders that are not as they start.
  const [toggled, setToggled] = useState(() => storedFolders(storageKey))
  const saved = useRef(toggled)
  const open = (paths: string[]) =>
    setToggled((old) => new Set(startOpen ? [...old].filter((path) => !paths.includes(path)) : [...old, ...paths]))
  /** Opens a folder and those it is in. At the top there is none to open. */
  const openDir = (dir: string) => open(foldersTo(join(dir, NEW)))
  // The folders of the open file open with it, and can be closed again.
  const [revealed, setRevealed] = useState(lastRevealed)
  if (selected !== revealed) {
    setRevealed(selected)
    if (selected) open(foldersTo(selected))
  }
  useEffect(() => onReveal?.(revealed), [onReveal, revealed])
  useEffect(() => {
    if (!storageKey) return
    // Only what changed here is written, as another tab may have changed other folders.
    const stored = storedFolders(storageKey)
    for (const path of saved.current) if (!toggled.has(path)) stored.delete(path)
    for (const path of toggled) if (!saved.current.has(path)) stored.add(path)
    saved.current = toggled
    try {
      localStorage.setItem(storageKey, [...stored].join('\n'))
    } catch {
      // The browser's storage is full: the folders are only remembered until the page closes.
    }
  }, [storageKey, toggled])
  const [scrolled, setScrolled] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const rows = useRef<HTMLDivElement>(null)
  const uploadDir = useRef('')
  const pointed = useRef<string | null>(null)
  const context = useContextMenu('File actions')
  const [menuId, setMenuId] = useState('')
  const menuRow = context.isOpen ? menuId : null

  // A folder clicked since the open file last changed: where new files go.
  const [clicked, setClicked] = useState<{ folder: string; file?: string } | null>(null)

  const base = useMemo(() => buildTree(files, emptyFolders), [files, emptyFolders])
  const folders = useMemo(() => foldersIn(base), [base])
  // The tree reads again only the rows whose object is new, so these must stay the same between renders.
  const nodes = useMemo(() => (naming && 'dir' in naming ? withNew(base, naming.dir, naming.id) : base), [base, naming])
  const folder = clicked && clicked.file === selected && folders.includes(clicked.folder) ? clicked.folder : null
  /** The id of the selected row. */
  const current = folder === null ? selected : folderId(folder)
  // The open file's folder is gone once its last file is.
  const beside = selected ? parentOf(selected) : ''
  const target = folder ?? (folders.includes(beside) ? beside : '')
  const expanded = folders.filter((path) => toggled.has(path) !== startOpen)

  // Its folders open before the row is looked for.
  if (goTo && files.includes(goTo) && foldersTo(goTo).some((path) => !expanded.includes(path))) open(foldersTo(goTo))
  const goToRow = useEffectEvent((path: string) => {
    const list = rows.current
    onWent?.()
    const index = rowsShown(base, new Set(expanded)).indexOf(path)
    if (!list || index < 0) return
    // Only the rows in sight exist, so it is scrolled to by where it will be.
    const top = TOP + index * ROW_HEIGHT
    if (top < list.scrollTop || top + ROW_HEIGHT > list.scrollTop + list.clientHeight) list.scrollTop = top - (list.clientHeight - ROW_HEIGHT) / 2
    const focus = (tries: number) => {
      const row = list.querySelector<HTMLElement>(`[data-key="${CSS.escape(path)}"]`)
      if (row) row.focus()
      else if (tries > 0) requestAnimationFrame(() => focus(tries - 1))
    }
    focus(20)
  })
  useEffect(() => {
    if (goTo) goToRow(goTo)
  }, [goTo])

  function point(path: string | null) {
    if (path === pointed.current) return
    pointed.current = path
    onPoint?.(path !== null && files.includes(path) ? path : null)
  }

  function toggle(path: string) {
    setToggled((old) => {
      const next = new Set(old)
      if (!next.delete(path)) next.add(path)
      return next
    })
  }

  function startNew(dir: string, kind: 'new' | 'new-folder' = 'new') {
    openDir(dir)
    setNaming({ id: kind === 'new' ? NEW : folderId(NEW), kind, dir })
  }

  function startUpload(dir: string) {
    uploadDir.current = dir
    picker.current?.click()
  }

  const isEmptyFolder = (path: string) => folders.includes(path) && !files.some((other) => other.startsWith(`${path}/`))

  const isTaken = (path: string) =>
    files.some((other) => isWithin(other, path) && changes?.get(other) !== 'deleted') || emptyFolders.some((other) => isWithin(other, path))

  /** Renames, and the folder that new files go in stays the same one. */
  async function follow(from: string, to: string) {
    // What was moved stays in sight, and a folder stays as open as it was.
    const inside = [...toggled].filter((path) => isWithin(path, from))
    open(foldersTo(to))
    setToggled((old) => new Set([...old, ...inside.map((path) => to + path.slice(from.length))]))
    if (!(await onRename?.(from, to))) return
    setClicked((old) => old && { folder: movedPath(old.folder, from, to), file: old.file && movedPath(old.file, from, to) })
  }

  const isGone = (id: string) =>
    !files.some((other) => (other === id || (id.endsWith('/') && other.startsWith(id))) && changes?.get(other) !== 'deleted') &&
    !(id.endsWith('/') && isEmptyFolder(pathOf(id)))

  const beingNamed = naming?.id ?? null
  const layoutOptions = useMemo(() => ({ rowSize: ROW_HEIGHT, naming: beingNamed }), [beingNamed])

  const [dropDir, setDropDir] = useState<string | null>(null)
  const dragged = useRef<string | null>(null)
  /** The folder under the pointer. Null while the keyboard is dragging. */
  const pointedDir = useRef<string | null>(null)
  const isAtEdge = useRef(false)
  const isDropping = useRef(false)

  const canDropIn = (dir: string) => {
    const id = dragged.current
    if (id === null) return false
    const from = pathOf(id)
    return dir !== parentOf(from) && !(id !== from && isWithin(dir, from))
  }

  /** The folder at this height in the window. Over a file is over the folder it is in. */
  function dirAt(y: number) {
    // Not elementFromPoint: rows ignore the pointer while the list scrolls.
    const under = [...rows.current!.querySelectorAll<HTMLElement>('[data-key]')].find((row) => {
      const box = row.getBoundingClientRect()
      return box.top <= y && y < box.bottom
    })
    const id = under?.dataset.key ?? ''
    return id.endsWith('/') ? pathOf(id) : parentOf(id)
  }

  /** React Aria tries the top when a folder refuses, but the pointer is still over the folder. */
  const dirOf = (target: DropTarget) => (target.type === 'root' ? (pointedDir.current ?? '') : pathOf(String(target.key)))

  async function dropIn(dir: string) {
    const from = dragged.current && pathOf(dragged.current)
    if (!from || !canDropIn(dir)) return
    const to = join(dir, nameOf(from))
    if (isTaken(to)) return void toast({ tone: 'bad', title: `${to} already exists`, detail: 'Rename one of them first.' })
    // React Aria selects rows that appear right after a drop, which here would open them.
    isDropping.current = true
    setTimeout(() => (isDropping.current = false), 100)
    await follow(from, to)
  }

  const { dragAndDropHooks } = useDragAndDrop({
    isDisabled: !canEdit,
    // No plain text, which the editor would insert.
    getItems: (keys) => [...keys].map((key) => ({ [DRAG_TYPE]: String(key) })),
    acceptedDragTypes: [DRAG_TYPE],
    getDropOperation: (target) => {
      // In Safari, React Aria scrolls the list, and only over what takes the drop. dropIn still refuses it.
      if (isAtEdge.current) return 'move'
      if (target.type === 'root') return canDropIn(dirOf(target)) ? 'move' : 'cancel'
      const id = String(target.key)
      return target.dropPosition === 'on' && id.endsWith('/') && canDropIn(pathOf(id)) ? 'move' : 'cancel'
    },
    dropTargetDelegate: {
      getDropTargetFromPoint: (_x, y) => {
        const list = rows.current!.getBoundingClientRect()
        const dir = dirAt(list.y + y)
        isAtEdge.current = y < SCROLL_EDGE || y > list.height - SCROLL_EDGE
        pointedDir.current = dir
        return dir ? { type: 'item', key: folderId(dir), dropPosition: 'on' } : { type: 'root' }
      },
    },
    onDragStart: ({ keys }) => {
      const id = String([...keys][0])
      dragged.current = id
      // The focused row stays when it scrolls out of sight. Any other goes away, which ends the drag.
      rows.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
      pointedDir.current = null
      isAtEdge.current = false
    },
    onDragEnd: () => {
      dragged.current = null
      setDropDir(null)
    },
    onDropEnter: ({ target }) => {
      const dir = dirOf(target)
      setDropDir(canDropIn(dir) ? dir : null)
    },
    onDropExit: () => setDropDir(null),
    // Not onRootDrop, which React Aria ignores for a tree's own rows.
    onDrop: ({ target }) => void dropIn(dirOf(target)),
    renderDragPreview: ([item]) => {
      const id = item[DRAG_TYPE]
      const name = nameOf(pathOf(id))
      return (
        <div {...stylex.props(styles.preview)}>
          {id.endsWith('/') ? <FolderIcon open={false} {...stylex.props(styles.icon)} /> : <FileIcon name={name} {...stylex.props(styles.icon)} />}
          <span {...stylex.props(shared.truncate)}>{name}</span>
        </div>
      )
    },
  })

  function finish(value: string) {
    const name = value.trim().replace(/^\/+|\/+$/g, '')
    setNaming(null)
    if (!name || !naming) return
    const from = 'dir' in naming ? null : naming.path
    const to = naming.kind === 'move' ? name : join('dir' in naming ? naming.dir : parentOf(naming.path), name)
    if (to === from) return
    if (!isValidPath(to)) return void toast({ tone: 'bad', title: `${to} can't be used as a name` })
    if (from !== null && to.startsWith(`${from}/`)) return void toast({ tone: 'bad', title: `${from} can't go inside itself` })
    if (isTaken(to)) return void toast({ tone: 'bad', title: `${to} already exists`, detail: 'Pick another name.' })
    if (from === null) open(foldersTo(to))
    if (naming.kind === 'new-folder') {
      onCreateFolder?.(to)
      // The next new file or upload goes in it.
      setClicked({ folder: to, file: selected })
    } else if (from === null) onCreate?.(to)
    else void follow(from, to)
  }

  function openMenu(event: MouseEvent) {
    const id = idAt(event.target)
    if (pathOf(id) === NEW || (!id && !canEdit)) return
    const path = pathOf(id)
    const isFile = id !== '' && id === path
    const isLive = !isGone(id)
    const isEmpty = !isFile && isEmptyFolder(path)
    const dir = isFile ? parentOf(path) : path
    const groups: MenuEntry[][] = [[], [], [], []]
    const [edit, take, add, remove] = groups
    if (canEdit && isFile && isLive && insertImage && IMAGE.test(path)) {
      edit.push({ label: `Insert in ${insertImage.name}`, icon: <Image size={14} />, run: () => insertImage.run(path) })
    }
    if (canEdit && path && isLive) {
      edit.push({ label: 'Rename', icon: <Pencil size={14} />, keys: RENAME_KEYS, run: () => setNaming({ id, kind: 'rename', path }) })
      if (isFile && onDuplicate) edit.push({ label: 'Duplicate', icon: <Copy size={14} />, run: () => onDuplicate(path) })
      edit.push({ label: 'Move', icon: <Folder size={14} />, run: () => setNaming({ id, kind: 'move', path }) })
    }
    if (canEdit && isFile && onDiscard && changes?.has(path)) {
      edit.push({ label: 'Discard changes', icon: <Undo size={14} />, danger: true, run: () => onDiscard(path) })
    }
    if (path) {
      // This menu is in place of the browser's, which has these for a link.
      const href = isFile ? hrefOf?.(path) : undefined
      if (href) {
        take.push(
          { label: 'Open in new tab', icon: <ArrowUpRight size={14} />, run: () => window.open(href, '_blank', 'noreferrer') },
          { label: 'Copy link', icon: <Link size={14} />, run: () => void copy('link', new URL(href, location.href).href) },
        )
      }
      take.push({ label: 'Copy path', icon: <Copy size={14} />, run: () => void copy('path', path) })
      if (isFile && isLive && onDownload) take.push({ label: 'Download', icon: <Download size={14} />, run: () => onDownload(path) })
      if (onHistory && !isEmpty) take.push({ label: isFile ? 'File history' : 'Folder history', icon: <History size={14} />, run: () => onHistory(path, !isFile) })
    }
    if (canEdit) {
      add.push(
        { label: 'New file', icon: <FilePlus size={14} />, run: () => startNew(dir) },
        ...(onCreateFolder ? [{ label: 'New folder', icon: <FolderPlus size={14} />, run: () => startNew(dir, 'new-folder') }] : []),
        { label: 'Upload files', icon: <Upload size={14} />, run: () => startUpload(dir) },
      )
      if (path && isLive && (isFile || isEmpty)) remove.push({ label: 'Delete', icon: <Trash2 size={14} />, keys: DELETE_KEYS, danger: true, run: () => onDelete?.(path) })
    }
    const entries = groups.filter((group) => group.length > 0).flatMap((group, i) => (i > 0 ? ['separator' as const, ...group] : group))
    setMenuId(id)
    context.show(event, entries)
  }

  const nameField = (initial: string) => (
    <input
      // The field appears because the person asked to type a name.
      autoFocus
      defaultValue={initial}
      aria-label={fieldNames[naming?.kind ?? 'new']}
      placeholder={naming?.kind === 'new-folder' ? 'Folder name' : 'name.typ'}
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

  function tickOf(node: TreeNode, { ticked, disabled, onChange }: Ticks) {
    const inside = node.children ? files.filter((path) => path.startsWith(`${node.path}/`)) : [node.path]
    const allowed = inside.filter((path) => !disabled.has(path))
    const count = allowed.filter((path) => ticked.has(path)).length
    return (
      <span {...stylex.props(styles.tick)}>
        <Checkbox
          quiet
          slot={null}
          aria-label={node.path}
          isSelected={count > 0 && count === allowed.length}
          isIndeterminate={count > 0 && count < allowed.length}
          isDisabled={allowed.length === 0}
          onChange={(isOn) => onChange(allowed, isOn)}
        />
      </span>
    )
  }

  const item = (node: TreeNode) => {
    const change = node.children ? undefined : changes?.get(node.path)
    const changeName = change && nameOfChange(change, node, renames?.get(node.path))
    const letter = change && (
      <span role="img" aria-label={changeName} title={changeName} {...stylex.props(styles.mark, ticks && styles.tickedMark, marks[change].style)}>
        {marks[change].letter}
      </span>
    )
    const here = people?.get(node.path) ?? []
    const isNaming = node.id === beingNamed && (node.path === NEW || !isGone(node.id))
    const changedInside = node.children && changes && [...changes.keys()].some((path) => path.startsWith(`${node.path}/`))
    const errorInside = node.children && errors && [...errors].some((path) => path.startsWith(`${node.path}/`))
    return (
      <TreeItem
        key={node.id}
        id={node.id}
        textValue={node.name || (node.children ? 'New folder' : 'New file')}
        className={(s) =>
          cls(styles.row, s.isHovered && dropDir === null && styles.hovered, s.isSelected && styles.selected, s.isSelected && ticks && styles.selectedTicked, s.isFocusVisible && shared.focusRow, !!dropDir && node.id.startsWith(folderId(dropDir)) && styles.dropRow, s.isDragging && styles.dragged, node.id === menuRow && styles.menuOpen)
        }
      >
        <TreeItemContent>
          {({ level, isExpanded }) => {
            return (
              <>
                {onRename && canEdit && !isNaming && !isGone(node.id) && (
                  <Button slot="drag" className={cls(styles.dragButton)}>
                    <Grip size={12} />
                  </Button>
                )}
                <RowLink
                  href={node.children || isNaming ? undefined : hrefOf?.(node.path)}
                  title={ticks && [node.path, notes?.get(node.path)].filter(Boolean).join('\n')}
                  styles={[styles.content, ticks && styles.ticked, styles.indent(level, start)]}
                >
                  {bare && Array.from({ length: level - 1 }, (_, depth) => <span key={depth} {...stylex.props(styles.guide(depth, start))} />)}
                  {node.children ? (
                    <Button slot="chevron" className={cls(styles.chevron)}>
                      <ChevronRight size={12} {...stylex.props(styles.chevronIcon, isExpanded && styles.open)} />
                    </Button>
                  ) : (
                    <span {...stylex.props(styles.spacer)} />
                  )}
                  {node.children ? <FolderIcon open={isExpanded} {...stylex.props(styles.icon)} /> : <FileIcon name={node.name} {...stylex.props(styles.icon)} />}
                  {isNaming ? (
                    nameField(naming?.kind === 'move' ? node.path : node.name)
                  ) : (
                    <span {...stylex.props(shared.truncate, shared.grow, change === 'deleted' && styles.deleted)}>{node.name}</span>
                  )}
                  {here.length > 0 && (
                    <span title={`${listOf.format(here.map((p) => p.name))} ${here.length === 1 ? 'has' : 'have'} this file open`} {...stylex.props(styles.people)}>
                      <AvatarStack people={here} size={18} />
                    </span>
                  )}
                  {!node.children && errors?.has(node.path) && (
                    <span role="img" aria-label="Has errors" title="Has errors" {...stylex.props(styles.error)}>
                      <CircleAlert size={14} />
                    </span>
                  )}
                  {!node.children && details ? details(node.path, letter) : letter}
                  {errorInside && !isExpanded && <span role="img" aria-label="Has errors" {...stylex.props(styles.inside, styles.errorInside)} />}
                  {changedInside && !isExpanded && <span role="img" aria-label="Has changes" {...stylex.props(styles.inside)} />}
                </RowLink>
                {ticks && tickOf(node, ticks)}
              </>
            )
          }}
        </TreeItemContent>
        {node.children && <Collection items={node.children}>{item}</Collection>}
      </TreeItem>
    )
  }

  return (
    <div {...stylex.props(styles.root)}>
      <PaneHeader title={heading ?? title} flush={flush} scrolled={scrolled}>
        {actions}
        {canEdit && (
          <>
            <IconButton label="New file" size="sm" onPress={() => startNew(target)}>
              <FilePlus size={15} />
            </IconButton>
            {onCreateFolder && (
              <IconButton label="New folder" size="sm" onPress={() => startNew(target, 'new-folder')}>
                <FolderPlus size={15} />
              </IconButton>
            )}
            <IconButton label={target ? `Upload files to ${target}` : 'Upload files'} size="sm" onPress={() => startUpload(target)}>
              <Upload size={15} />
            </IconButton>
          </>
        )}
      </PaneHeader>
      <div
        {...stylex.props(styles.tree, bare && styles.bareTree)}
        onContextMenu={openMenu}
        onDragStartCapture={(e) => {
          const id = idAt(e.target)
          if (naming || !id || isGone(id)) e.preventDefault()
        }}
        onDragOverCapture={(e) => {
          // React Aria looks again only when the pointer moves, but scrolling puts another row under it.
          if (!e.nativeEvent.isTrusted || dragged.current === null || dirAt(e.clientY) === pointedDir.current) return
          const { clientX, clientY, dataTransfer } = e
          e.target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, clientX: clientX + 1, clientY, dataTransfer }))
        }}
        onPointerOver={(e) => point(idAt(e.target) || null)}
        onPointerLeave={() => point(null)}
        onDoubleClick={(e) => {
          const path = idAt(e.target)
          if ( files.includes(path)) onKeep?.(path)
        }}
        onKeyDownCapture={(e) => {
          if (!(e.target instanceof HTMLInputElement)) {
            const id = idAt(e.target)
            if (!canEdit || isGone(id)) return
            const path = pathOf(id)
            if (matches(e, RENAME_KEYS)) setNaming({ id, kind: 'rename', path })
            else if (matches(e, DELETE_KEYS) && (id === path || isEmptyFolder(path))) onDelete?.(path)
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
            ref={rows}
            aria-label={title}
            // Without a way to rename, nothing can move.
            dragAndDropHooks={onRename && dragAndDropHooks}
            className={cls(styles.rows, bare && styles.bareRows, ticks && !flush && styles.underTitle, dropDir === '' && styles.dropTop)}
            onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}
            items={nodes}
            dependencies={[files, emptyFolders, changes, renames, errors, people, naming, ticks, details, notes, menuRow, dropDir, canEdit, hrefOf]}
            selectionMode="single"
            selectedKeys={current ? [current] : []}
            onSelectionChange={(keys) => {
              if (isDropping.current) return
              // Pressing the selected row again reports nothing selected.
              const id = ([...keys] as string[])[0] ?? current
              if (!id || pathOf(id) === NEW) return
              const path = pathOf(id)
              if (id !== path) {
                setClicked({ folder: path, file: selected })
                toggle(path)
              } else {
                setClicked(null)
                onSelect(path)
              }
            }}
            expandedKeys={expanded.map(folderId)}
            onExpandedChange={(keys) =>
              setToggled((old) => new Set([...[...old].filter((path) => !folders.includes(path)), ...folders.filter((path) => keys.has(folderId(path)) !== startOpen)]))
            }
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
          const dir = uploadDir.current
          const picked = [...(e.target.files ?? [])]
          e.target.value = ''
          if (picked.length === 0) return
          openDir(dir)
          onUpload?.(dir, picked)
        }}
      />
    </div>
  )
}
