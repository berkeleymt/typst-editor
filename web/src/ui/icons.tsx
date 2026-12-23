/*
 * Every icon in the app, under names of our own, so the icon set is this file's choice alone.
 */
import { DotsThree, IconContext, type IconProps, SidebarSimple, SlidersHorizontal } from '@phosphor-icons/react'
import type { ReactNode } from 'react'

export {
  ArrowsInSimple as Collapse,
  ArrowsOutSimple as Expand,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpRight,
  TextB as Bold,
  BookOpenText as BookText,
  Check,
  CaretLeft as ChevronLeft,
  CaretRight as ChevronRight,
  CaretUpDown as ChevronsUpDown,
  WarningCircle as CircleAlert,
  CheckCircle as CircleCheck,
  CloudSlash as CloudOff,
  Code,
  Link,
  Copy,
  DotsSixVertical as Grip,
  DownloadSimple as Download,
  Eye,
  File,
  NotePencil as FilePenLine,
  FilePlus,
  FileText,
  WarningDiamond as FileWarning,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitCommit as GitCommitHorizontal,
  ClockCounterClockwise as History,
  Image,
  Info,
  TextItalic as Italic,
  Lock,
  Minus,
  Monitor,
  Moon,
  SidebarSimple as PanelLeft,
  PencilSimple as Pencil,
  ArrowCounterClockwise as Undo,
  PushPin as Pin,
  Plus,
  MagnifyingGlass as Search,
  GearSix as Settings,
  Sun,
  Trash as Trash2,
  Warning as TriangleAlert,
  TextAa as Type,
  ArrowsOutLineVertical as UnfoldVertical,
  UploadSimple as Upload,
  Users,
  X,
  MagnifyingGlassPlus as ZoomIn,
  MagnifyingGlassMinus as ZoomOut,
} from '@phosphor-icons/react'

const filled = { weight: 'fill' } as const
const regular = { weight: 'regular' } as const

/** Fills the icons inside while `on`, for what is selected or switched on. */
export const Icons = ({ on, children }: { on: boolean; children: ReactNode }) => (
  <IconContext.Provider value={on ? filled : regular}>{children}</IconContext.Provider>
)

export const PanelRight = (props: IconProps) => <SidebarSimple mirrored {...props} />

/** Bold, as its dots all but vanish at the regular weight. */
export const MoreHorizontal = (props: IconProps) => <DotsThree weight="bold" {...props} />

/** Two upright sliders, the left one set higher. Phosphor only has the pair lying down. */
export const Controls = (props: IconProps) => <SlidersHorizontal {...props} style={{ transform: 'scaleX(-1) rotate(90deg)' }} />
