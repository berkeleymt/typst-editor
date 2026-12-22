/*
 * The app's look: every color, size and font. Change it here.
 *
 * Each color is `light-dark(light, dark)`, so `color-scheme` alone picks the
 * theme, for the page or for any part of it.
 */
import * as stylex from '@stylexjs/stylex'

export const color = stylex.defineVars({
  // Layers, back to front: the window, panels on it, controls and cards on a panel, things that float.
  window: 'light-dark(oklch(0.957 0.0035 255), oklch(0.185 0.005 255))',
  /** The row of open files on top of a panel; the open one is the panel's own color. */
  strip: 'light-dark(oklch(0.974 0.0021 255), oklch(0.204 0.005 255))',
  panel: 'light-dark(oklch(0.998 0.0004 255), oklch(0.222 0.005 255))',
  card: 'light-dark(oklch(1 0 0), oklch(0.257 0.005 255))',
  float: 'light-dark(oklch(1 0 0), oklch(0.282 0.005 255))',
  /** The chosen part of a segmented control, on its darker track. */
  thumb: 'light-dark(oklch(1 0 0), oklch(0.387 0.005 255))',
  hover: 'light-dark(oklch(0.3 0.0105 255 / 5%), oklch(0.95 0.005 255 / 6%))',
  pressed: 'light-dark(oklch(0.3 0.0105 255 / 10%), oklch(0.95 0.005 255 / 11%))',

  /** The line being typed on. */
  currentLine: 'light-dark(oklch(0.3 0.0105 255 / 3.5%), oklch(0.95 0.005 255 / 4%))',

  ink: 'light-dark(oklch(0.25 0.007 255), oklch(0.93 0.0015 255))',
  ink2: 'light-dark(oklch(0.43 0.007 255), oklch(0.77 0.003 255))',
  ink3: 'light-dark(oklch(0.53 0.007 255), oklch(0.66 0.004 255))',

  line: 'light-dark(oklch(0.3 0.0105 255 / 11%), oklch(0.95 0.005 255 / 10%))',
  lineStrong: 'light-dark(oklch(0.3 0.0105 255 / 21%), oklch(0.95 0.005 255 / 19%))',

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
  bad: 'light-dark(oklch(0.51 0.185 26), oklch(0.75 0.135 22))',
  badSoft: 'light-dark(oklch(0.55 0.19 26 / 10%), oklch(0.7 0.16 22 / 16%))',
  badFill: 'light-dark(oklch(0.53 0.19 26), oklch(0.54 0.18 26))',

  scrim: 'light-dark(oklch(0.25 0.007 255 / 28%), oklch(0.06 0.005 255 / 58%))',
})

export const syntax = stylex.defineVars({
  comment: 'light-dark(oklch(0.54 0.006 262), oklch(0.64 0.0054 262))',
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
