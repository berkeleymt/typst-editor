import * as stylex from '@stylexjs/stylex'

import { color, font, motion, radius, text } from './tokens.stylex'

type Style = stylex.StyleXStyles | false | null | undefined

/** The class for some styles, later ones winning: what React Aria's `className` functions return. */
export const cls = (...styles: Style[]) => stylex.props(...styles).className ?? ''

/** Styles more than one component needs. */
export const shared = stylex.create({
  focus: { outline: '1.5px solid var(--focus-ring)', outlineOffset: 2 },
  focusInset: { outline: '1.5px solid var(--focus-ring)', outlineOffset: -3 },
  /** Rows in a list, over whatever fill they have. */
  focusRow: { backgroundImage: 'linear-gradient(var(--focus-row), var(--focus-row))' },
  disabled: { opacity: 0.42 },
  truncate: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 },
  grow: { flexGrow: 1, minWidth: 0 },
  /** Around an icon beside text that may wrap: as tall as one line, so the icon is centered on the first. */
  firstLine: { display: 'grid', placeItems: 'center', flexShrink: 0, height: '1lh' },
  code: { fontFamily: font.code },
  inlineCode: { fontFamily: font.inline },
  /** The one you're looking at, among tabs or views: raised off a gray strip. Rows in a list fill with gray instead. */
  current: { color: color.ink, backgroundColor: color.thumb, boxShadow: `0 0 0 1px ${color.line}` },
  field: {
    width: '100%',
    minWidth: 0,
    height: 30,
    paddingInline: 8,
    borderRadius: radius.control,
    borderWidth: 1,
    borderColor: color.lineStrong,
    backgroundColor: color.card,
    fontSize: text.body,
    transitionProperty: 'border-color',
    transitionDuration: motion.quick,
  },
  fieldHovered: { borderColor: color.ink3 },
  fieldFocused: { borderColor: color.accentText },
  fieldInvalid: { borderColor: color.bad },
  /** Behind an image: shows what is transparent. Light in both themes, so that dark drawings stay readable. */
  checkered: {
    backgroundColor: 'oklch(1 0 0)',
    backgroundImage: 'repeating-conic-gradient(oklch(0.93 0 0) 0 25%, transparent 0 50%)',
    backgroundSize: '16px 16px',
  },
})
