/*
 * The app's look: every color, size and font. Change it here.
 *
 * Each color is `light-dark(light, dark)`, so `color-scheme` alone picks the
 * theme, for the page or for any part of it.
 */
import * as stylex from '@stylexjs/stylex'

export const color = stylex.defineVars({
  // Layers, back to front: the window, panels on it, controls and cards on a panel, things that float.
  window: 'light-dark(oklch(0.945 0 0), oklch(0.155 0 0))',
  /** The row of open files on top of a panel; the open one is the panel's own color. */
  strip: 'light-dark(oklch(0.968 0 0), oklch(0.188 0 0))',
  panel: 'light-dark(oklch(0.998 0 0), oklch(0.216 0 0))',
  card: 'light-dark(oklch(1 0 0), oklch(0.257 0 0))',
  float: 'light-dark(oklch(1 0 0), oklch(0.282 0 0))',
  /** The chosen part of a segmented control, on its darker track. */
  thumb: 'light-dark(oklch(1 0 0), oklch(0.387 0 0))',
  hover: 'light-dark(oklch(0.3 0 0 / 5%), oklch(0.95 0 0 / 6%))',
  pressed: 'light-dark(oklch(0.3 0 0 / 10%), oklch(0.95 0 0 / 11%))',

  /** The line being typed on. */
  currentLine: 'light-dark(oklch(0.3 0 0 / 3.5%), oklch(0.95 0 0 / 4%))',

  ink: 'light-dark(oklch(0.25 0 0), oklch(0.93 0 0))',
  ink2: 'light-dark(oklch(0.43 0 0), oklch(0.77 0 0))',
  ink3: 'light-dark(oklch(0.53 0 0), oklch(0.66 0 0))',

  line: 'light-dark(oklch(0.3 0 0 / 11%), oklch(0.95 0 0 / 10%))',
  lineStrong: 'light-dark(oklch(0.3 0 0 / 21%), oklch(0.95 0 0 / 19%))',

  // The one accent: Berkeley blue, lifted enough to read on a screen.
  accent: 'light-dark(oklch(0.48 0.145 258), oklch(0.55 0.15 258))',
  accentHover: 'light-dark(oklch(0.43 0.14 258), oklch(0.6 0.15 258))',
  accentText: 'light-dark(oklch(0.47 0.145 258), oklch(0.79 0.1 256))',
  accentSoft: 'light-dark(oklch(0.5 0.14 258 / 11%), oklch(0.68 0.13 258 / 19%))',
  onAccent: 'oklch(0.99 0 0)',

  ok: 'light-dark(oklch(0.48 0.115 152), oklch(0.79 0.13 152))',
  okSoft: 'light-dark(oklch(0.55 0.13 152 / 12%), oklch(0.79 0.13 152 / 14%))',
  warn: 'light-dark(oklch(0.5 0.105 70), oklch(0.83 0.125 84))',
  warnSoft: 'light-dark(oklch(0.75 0.15 80 / 18%), oklch(0.83 0.125 84 / 14%))',
  /** The name of what was edited. */
  changed: 'light-dark(oklch(0.55 0.115 88), oklch(0.85 0.14 92))',
  bad: 'light-dark(oklch(0.51 0.185 26), oklch(0.75 0.135 22))',
  badSoft: 'light-dark(oklch(0.55 0.19 26 / 10%), oklch(0.7 0.16 22 / 16%))',
  badFill: 'light-dark(oklch(0.53 0.19 26), oklch(0.54 0.18 26))',

  // Diffs, in the colors of diffs.com: bars and line numbers, then what is behind a line, its number, and the words that differ.
  diffAdded: 'light-dark(#0dbe4e, #5ecc71)',
  diffAddedLine: 'light-dark(rgb(13 190 78 / 12%), rgb(94 204 113 / 20%))',
  diffAddedNumber: 'light-dark(rgb(13 190 78 / 9%), rgb(94 204 113 / 15%))',
  diffAddedWord: 'light-dark(rgb(13 190 78 / 15%), rgb(94 204 113 / 20%))',
  diffDeleted: 'light-dark(#ff2e3f, #ff6762)',
  diffDeletedLine: 'light-dark(rgb(255 46 63 / 12%), rgb(255 103 98 / 20%))',
  diffDeletedNumber: 'light-dark(rgb(255 46 63 / 9%), rgb(255 103 98 / 15%))',
  diffDeletedWord: 'light-dark(rgb(255 46 63 / 15%), rgb(255 103 98 / 20%))',
  diffEdited: 'light-dark(#d5a910, #ffd452)',

  scrim: 'light-dark(oklch(0.25 0 0 / 28%), oklch(0.06 0 0 / 58%))',
})

export const syntax = stylex.defineVars({
  comment: 'light-dark(oklch(0.54 0 0), oklch(0.64 0 0))',
  keyword: 'light-dark(oklch(0.47 0.16 305), oklch(0.8 0.105 305))',
  function: 'light-dark(oklch(0.47 0.135 256), oklch(0.8 0.095 252))',
  string: 'light-dark(oklch(0.46 0.11 152), oklch(0.81 0.11 152))',
  number: 'light-dark(oklch(0.5 0.14 45), oklch(0.81 0.105 60))',
  math: 'light-dark(oklch(0.47 0.095 205), oklch(0.81 0.085 205))',
})

export const font = stylex.defineVars({
  ui: "'IBM Plex Sans Variable', system-ui, sans-serif",
  /** Whole documents: the editor and diffs. */
  code: "'Devin Mono', ui-monospace, monospace",
  /** Code inside interface text: a path, a commit id, a command. */
  inline: "'Devin Duo', ui-monospace, monospace",
})

export const text = stylex.defineVars({
  micro: '12px',
  small: '13px',
  body: '14px',
  /** The editor. */
  code: '15px',
  heading: '16px',
  display: '22px',
})

export const radius = stylex.defineVars({
  inner: '4px',
  control: '6px',
  panel: '8px',
  float: '10px',
  dialog: '12px',
  full: '999px',
})

export const motion = stylex.defineVars({
  /** Color changes under the pointer. */
  quick: '90ms',
  /** Things that open, slide or grow. */
  move: '170ms',
  ease: 'cubic-bezier(0.2, 0.8, 0.25, 1)',
})
