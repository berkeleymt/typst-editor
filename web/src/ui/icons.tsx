/* oxlint-disable react/only-export-components -- The icons are components, which the rule cannot see as functions make them. */
/*
 * Every icon in the app, under names of our own, so the icon set is this file's choice alone.
 * They are Zed's, and Lucide's where Zed has none, or has only one of a pair that is seen side by side.
 */
import * as lucide from 'lucide-react'
import { createElement, type SVGProps } from 'react'

export type IconProps = Omit<SVGProps<SVGSVGElement>, 'children' | 'ref'> & { size?: number }

const files = import.meta.glob<string>('./zed/**/*.svg', { eager: true, query: '?raw', import: 'default' })

/** An icon from what is inside its `<svg>`, drawn on 16 by 16. Line breaks would count as text of the row or button it is in. */
const drawn = (inside: string) =>
  function Icon({ size = 16, ...props }: IconProps) {
    return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden {...props} dangerouslySetInnerHTML={{ __html: inside }} />
  }

const zed = (name: string) => drawn(files[`./zed/${name}.svg`].replace(/^<svg[^>]*>|<\/svg>\s*$|\n/g, ''))

/** Lucide's icon with the margin and line width of Zed's. */
const fromLucide = (Icon: lucide.LucideIcon) => (props: IconProps) => <Icon size={16} viewBox="-2 -2 28 28" strokeWidth={2.1} {...props} />

export const ArrowUpRight = zed('arrow_up_right')
export const BookText = zed('book')
export const CaseSensitive = zed('case_sensitive')
export const Check = zed('check')
export const ChevronRight = zed('chevron_right')
export const ChevronsUpDown = zed('chevron_up_down')
export const CircleAlert = zed('x_circle')
export const CircleCheck = zed('todo_complete')
export const CloudOff = zed('disconnected')
export const Collapse = zed('minimize')
export const Copy = zed('copy')
export const Download = zed('download')
export const Expand = zed('maximize')
export const Eye = zed('eye')
export const File = zed('file')
export const FileText = zed('file_text_outlined')
export const Folder = zed('folder')
export const FolderOpen = zed('folder_open')
export const GitBranch = zed('git_branch')
export const GitCommitHorizontal = zed('git_commit')
export const History = zed('history_rerun')
export const Image = zed('image')
export const Info = zed('info')
export const Link = zed('link')
export const Lock = zed('lock')
export const Minus = zed('dash')
export const Monitor = zed('screen')
export const MoreHorizontal = zed('ellipsis')
export const Pencil = zed('pencil')
export const Pin = zed('pin')
export const Plus = zed('plus')
export const Refresh = zed('rotate_cw')
export const Search = zed('magnifying_glass')
export const Settings = zed('settings')
export const Trash2 = zed('trash')
export const TriangleAlert = zed('warning')
export const Undo = zed('undo')
export const UnfoldVertical = zed('expand_vertical')
export const Users = zed('user_group')
export const WholeWord = zed('whole_word')
export const X = zed('close')

export const Bold = fromLucide(lucide.Bold)
export const FilePlus = fromLucide(lucide.FilePlus)
export const FolderPlus = fromLucide(lucide.FolderPlus)
export const Grip = fromLucide(lucide.GripVertical)
export const Italic = fromLucide(lucide.Italic)
export const Moon = fromLucide(lucide.Moon)
export const Sun = fromLucide(lucide.Sun)
export const Upload = fromLucide(lucide.Upload)
export const ZoomIn = fromLucide(lucide.ZoomIn)
export const ZoomOut = fromLucide(lucide.ZoomOut)

const Sliders = zed('filter')
/** Two upright sliders, the left one set higher. Zed only has the pair lying down. */
export const Controls = (props: IconProps) => <Sliders {...props} style={{ transform: 'scaleX(-1) rotate(90deg)' }} />

/** An icon that shows whether what it stands for is open. */
const either = (closed: string, open: string) => {
  const [Closed, Open] = [zed(closed), zed(open)]
  return ({ open, ...props }: IconProps & { open: boolean }) => (open ? <Open {...props} /> : <Closed {...props} />)
}

export const PanelLeft = either('threads_sidebar_left_closed', 'threads_sidebar_left_open')
export const PanelRight = either('threads_sidebar_right_closed', 'threads_sidebar_right_open')
export const FolderIcon = either('files/folder', 'files/folder_open')

/** Zed has none for Typst, so this is the "t" of its logo, from https://typst.app/assets/images/typst.svg. */
const typst = drawn(
  '<path transform="translate(4.45 2) scale(0.4917)" fill="currentColor" d="M7.88785 18.1481C7.88785 19.2805 8.05033 20.0404 8.3753 20.4278C8.70026 20.8152 9.29111 21.0089 10.1478 21.0089C11.0341 21.0089 12.1715 20.5619 13.56 19.6679L14.4463 21.143C11.8465 23.3184 9.70471 24.4061 8.02079 24.4061C6.33687 24.4061 5.00745 24.0038 4.03255 23.1992C3.05765 22.3648 2.5702 20.9046 2.5702 18.8186V7.10728H0.35451L0 5.45338L2.5702 4.64879V2.45849L7.88785 0V4.91699L13.1169 4.51469L12.6294 7.42018L7.88785 7.24138V18.1481Z"/>',
)
const book = zed('files/book')
const code = zed('files/code')
const font = zed('files/font')
const image = zed('files/image')
const table = zed('files/database')
const yaml = zed('files/yaml')
const other = zed('files/file')

/** The icon for each ending, as Zed pairs them. */
const kinds = new Map([
  ['typ', typst],
  ['md', book],
  ['txt', book],
  ['pdf', book],
  ['csv', table],
  ['tsv', table],
  ['png', image],
  ['jpg', image],
  ['jpeg', image],
  ['gif', image],
  ['webp', image],
  ['svg', image],
  ['ttf', font],
  ['otf', font],
  ['ttc', font],
  ['woff', font],
  ['woff2', font],
  ['json', code],
  ['yaml', yaml],
  ['yml', yaml],
  ['toml', zed('files/toml')],
])

export function FileIcon({ name, ...props }: IconProps & { name: string }) {
  return createElement(kinds.get(name.split('.').pop()!.toLowerCase()) ?? other, props)
}
