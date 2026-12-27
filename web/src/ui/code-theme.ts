import { HighlightStyle, syntaxHighlighting } from '@codemirror/language'
import type { Extension } from '@codemirror/state'
import { EditorView } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'

import { color, font, radius, syntax, text } from './tokens.stylex'

const floating = {
  backgroundColor: color.float,
  color: color.ink,
  border: 'none',
  borderRadius: radius.control,
  boxShadow: `0 0 0 1px ${color.lineStrong}`,
}

const look = EditorView.theme({
  '&': { height: '100%', fontSize: text.code, backgroundColor: 'transparent', color: color.ink },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: font.code, lineHeight: '1.65', fontVariantLigatures: 'none' },
  '.cm-content': { paddingBlock: '4px 40vh', caretColor: color.ink },
  '.cm-line': { paddingInline: '4px 20px' },
  '.cm-gutters': { backgroundColor: 'transparent', color: `color-mix(in oklab, ${color.ink3} 75%, transparent)`, border: 'none', fontFamily: font.ui, fontVariantNumeric: 'tabular-nums' },
  '.cm-activeLineGutter': { backgroundColor: color.currentLine, color: color.ink },
  '.cm-activeLine': { backgroundColor: color.currentLine },
  // Nothing in a gutter makes it wider, so the text beside it never moves. Each one has a width of its own.
  '.cm-gutter': { contain: 'inline-size' },
  '.cm-foldGutter .cm-gutterElement > span': { opacity: '0', transition: 'opacity 90ms' },
  '.cm-gutters:hover .cm-foldGutter .cm-gutterElement > span, .cm-foldGutter span[title="Unfold line"]': { opacity: '1' },
  '.cm-foldPlaceholder': { margin: '0 6px', padding: '0 5px', border: 'none', borderRadius: radius.inner, backgroundColor: color.pressed, color: color.ink2 },
  // CodeMirror sizes the cursor to the letters; draw it as tall as the line.
  '.cm-cursor': { borderLeft: 'none' },
  '.cm-cursor::before': {
    content: '""',
    position: 'absolute',
    top: '50%',
    left: '-0.75px',
    width: '1.5px',
    height: '1.65em',
    transform: 'translateY(-50%)',
    backgroundColor: color.ink,
  },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    backgroundColor: color.accentSoft,
  },
  '.cm-selectionMatch': { backgroundColor: color.warnSoft },
  '&.cm-focused .cm-matchingBracket': { backgroundColor: color.pressed, boxShadow: `0 0 0 1px ${color.lineStrong}`, borderRadius: '2px' },
  '.cm-searchMatch': { backgroundColor: color.warnSoft, borderRadius: '2px' },
  '.cm-searchMatch-selected': { boxShadow: `0 0 0 1px ${color.warn}` },

  // Vim's block cursor and its command line. While a command waits for more keys, the plugin makes the
  // cursor shorter from the top and its letter transparent; the letter stays put and only the block is cut.
  '&.cm-focused .cm-fat-cursor, .cm-fat-cursor': {
    display: 'flex',
    alignItems: 'flex-end',
    minWidth: '1ch', // A flex box leaves out text that is only a space.
    lineHeight: 'normal !important',
    background: 'none !important',
    color: `${color.panel} !important`,
    isolation: 'isolate',
  },
  '.cm-fat-cursor[style*="color: transparent"]': { clipPath: 'inset(0 0 -1em)' },
  '.cm-fat-cursor::before': {
    content: '""',
    position: 'absolute',
    zIndex: '-1',
    insetInline: '0',
    bottom: 'calc((1lh - 1.65em) / 2)',
    height: '1.65em',
    backgroundColor: color.ink,
  },
  '&:not(.cm-focused) .cm-fat-cursor': { color: 'transparent !important', outline: 'none !important' },
  '&:not(.cm-focused) .cm-fat-cursor::before': { backgroundColor: 'transparent', boxShadow: `inset 0 0 0 1px ${color.ink3}` },
  '.cm-panels': { backgroundColor: color.panel, color: color.ink },
  '.cm-panels-bottom': { borderTop: `1px solid ${color.line}` },
  '.cm-vim-panel': { padding: '5px 14px', fontFamily: font.ui, fontSize: text.body },
  '.cm-vim-message': { color: `${color.ink} !important` },
  '.cm-vim-message.cm-vim-problem': { color: `${color.bad} !important` },
  // The colon has its own font.
  '.cm-vim-panel span': { fontFamily: `${font.ui} !important` },
  '.cm-vim-panel input': { fontFamily: font.ui, color: color.ink },

  // Below dialogs, which can open while one shows.
  '.cm-tooltip': { ...floating, zIndex: '30', overflow: 'hidden', fontFamily: font.ui, fontSize: text.body },
  '.cm-tooltip.cm-lsp-signature-tooltip': {
    boxSizing: 'border-box',
    maxWidth: 'min(30em, var(--editor-width))',
    overflowY: 'auto',
    overflowWrap: 'anywhere',
    outline: 'none',
  },
  '.cm-lsp-signature-tooltip :is(.cm-lsp-signature, .cm-lsp-signature-num, code, pre)': { fontFamily: font.ui },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: font.ui,
    boxSizing: 'border-box',
    // Less the popup's border.
    minWidth: 'min(250px, calc(var(--editor-width) - 2px))',
    maxWidth: 'min(700px, calc(var(--editor-width) - 2px))',
  },
  '.cm-tooltip-autocomplete > ul': { padding: '4px', maxHeight: '260px' },
  '.cm-tooltip-autocomplete > ul > li': { padding: '3px 8px !important', borderRadius: radius.inner },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: color.pressed, color: color.ink },
  '.cm-completionMatchedText': { textDecoration: 'none', color: color.accentText, fontWeight: '600' },
  '.cm-completionDetail': { color: color.ink3, fontStyle: 'normal' },

  // What shows when the pointer rests on a name; see `lsp/hover.ts`.
  '.cm-docs': { boxSizing: 'border-box', maxWidth: 'min(560px, var(--editor-width))', maxHeight: '320px', overflowY: 'auto', padding: '8px 12px', lineHeight: '1.5' },
  '.cm-docs pre, .cm-docs code': { fontFamily: font.ui },
  '.cm-docs pre': { margin: '0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' },
  '.cm-docs-signature + *, .cm-docs-text + .cm-docs-parameters, * + .cm-docs-links': {
    marginTop: '8px',
    paddingTop: '8px',
    borderTop: `1px solid ${color.line}`,
  },
  '.cm-docs-text': { color: color.ink2 },
  '.cm-docs-text > *': { margin: '0', fontSize: 'inherit' },
  '.cm-docs .cm-docs-text > * + *': { marginTop: '6px' },
  '.cm-docs-text ul, .cm-docs-text ol': { paddingLeft: '18px' },
  '.cm-docs-text ul': { listStyle: 'disc' },
  '.cm-docs-text ol': { listStyle: 'decimal' },
  '.cm-docs-text a': { color: color.accentText },
  '.cm-docs-parameters': { marginBlock: '0' },
  '.cm-docs-parameters dt': { color: color.ink },
  '.cm-docs-parameters dd': { margin: '0' },
  '.cm-docs-parameters dd + dt': { marginTop: '8px' },

  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: `underline wavy ${color.bad} 1px`, textUnderlineOffset: '3px' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: `underline wavy ${color.warn} 1px`, textUnderlineOffset: '3px' },
  '.cm-lintRange-active': { backgroundColor: 'transparent' },
  '.cm-lintPoint-error::after': { borderBottomColor: color.bad },
  '.cm-lintPoint-warning::after': { borderBottomColor: color.warn },
  '.cm-tooltip-lint': { padding: '8px 12px', maxWidth: '560px' },
  '.cm-diagnostic': { padding: '0', margin: '0', border: 'none' },
  '.cm-diagnostic + .cm-diagnostic': { marginTop: '6px' },
  '.cm-diagnostic-error': { color: color.bad },
  '.cm-diagnostic-warning': { color: color.warn },

  // Other people's cursors.
  '.cm-colleagues': { width: '100%', pointerEvents: 'none' },
  '.cm-colleagueRow': { width: '100%' },
  '.cm-colleague': { position: 'absolute', insetBlock: '0', left: 'calc(var(--left) - 1px)', width: '2px', backgroundColor: 'var(--color)' },
  '.cm-colleagueLabel': { position: 'absolute', bottom: '100%', display: 'flex', width: '100%' },
  // What is left of the name, which gives way to keep the name inside the editor.
  '.cm-colleagueLabel::before': { content: '""', flex: '0 1 calc(var(--left) - 1px)' },
  '.cm-colleagueName': {
    flexShrink: '0',
    maxWidth: '100%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    padding: '1px 5px',
    borderRadius: '4px 4px 4px 0',
    backgroundColor: 'var(--color)',
    fontFamily: font.ui,
    fontSize: text.micro,
    fontWeight: '550',
    lineHeight: 'normal',
    whiteSpace: 'nowrap',
    color: color.panel,
  },
  // Above the first line it would be cut off, or be over a file's row.
  '.cm-colleagueAtTop > .cm-colleagueLabel': { top: '100%', bottom: 'auto' },
  '.cm-colleagueAtTop .cm-colleagueName': { borderRadius: '0 4px 4px 4px' },
})

export const codeColors = HighlightStyle.define([
  { tag: t.comment, color: syntax.comment, fontStyle: 'italic' },
  { tag: t.keyword, color: syntax.keyword },
  { tag: [t.function(t.variableName), t.labelName], color: syntax.function },
  { tag: [t.string, t.monospace], color: syntax.string },
  { tag: [t.number, t.escape], color: syntax.number },
  { tag: t.special(t.string), color: syntax.math },
  { tag: t.heading, fontWeight: '700' },
  { tag: t.strong, fontWeight: '700' },
  { tag: t.emphasis, fontStyle: 'italic' },
  { tag: [t.bracket, t.operator], color: color.ink2 },
])

export const codeTheme: Extension = [look, syntaxHighlighting(codeColors)]
