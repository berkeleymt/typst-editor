const modifiers = new Set(['Shift', 'Control', 'Alt', 'Meta'])

/**
 * Marks the page while the pointer was used last, which hides the keyboard's
 * focus marks (see global.css). `:focus-visible` isn't enough: a click that
 * also moves the focus in code, like opening a file, counts as visible there.
 */
export function watchInputKind() {
  const root = document.documentElement
  window.addEventListener('pointerdown', () => root.setAttribute('data-pointer', ''), true)
  window.addEventListener('keydown', (e) => !modifiers.has(e.key) && root.removeAttribute('data-pointer'), true)
}
