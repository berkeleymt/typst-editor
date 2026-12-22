const key = (workspace: string) => `typst-editor:editing:${workspace}`

/** Whether this browser was editing the workspace, rather than reading it, when it was last open. */
export const wasEditing = (workspace: string) => localStorage.getItem(key(workspace)) === 'on'

export function rememberEditing(workspace: string, isEditing: boolean) {
  if (isEditing) localStorage.setItem(key(workspace), 'on')
  else localStorage.removeItem(key(workspace))
}
