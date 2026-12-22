import * as stylex from '@stylexjs/stylex'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useId } from 'react'

import { changeWorkspaceSettings, type Workspace, workspaceQuery } from '../lib/api'
import { Switch } from '../ui/choice'
import { Dialog } from '../ui/dialog'
import { color, text } from '../ui/tokens.stylex'

const styles = stylex.create({
  hint: { marginTop: 4, paddingRight: 48, fontSize: text.small, color: color.ink2, textWrap: 'pretty' },
  error: { marginTop: 8, fontSize: text.small, color: color.bad },
})

type Props = { workspace: Workspace; isOpen: boolean; onOpenChange: (open: boolean) => void }

/** What a workspace's admins decide for everyone in it. */
export function WorkspaceSettings({ workspace, isOpen, onOpenChange }: Props) {
  const hint = useId()
  const queryClient = useQueryClient()
  const change = useMutation({
    mutationFn: (draftDescriptions: boolean) =>
      changeWorkspaceSettings(workspace.slug, { draft_descriptions: draftDescriptions }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: workspaceQuery(workspace.slug).queryKey }),
  })

  return (
    <Dialog title="Workspace settings" description={workspace.name} isOpen={isOpen} onOpenChange={onOpenChange}>
      <Switch
        aria-describedby={hint}
        isSelected={change.isPending ? change.variables : workspace.draft_descriptions}
        isDisabled={change.isPending}
        onChange={(on) => change.mutate(on)}
      >
        Draft commit descriptions
      </Switch>
      <p id={hint} {...stylex.props(styles.hint)}>
        Sends the changes you're committing to a language model. Turn off for unreleased problems.
      </p>
      {change.error && (
        <p role="alert" {...stylex.props(styles.error)}>
          Couldn't save this: {change.error.message}
        </p>
      )}
    </Dialog>
  )
}
