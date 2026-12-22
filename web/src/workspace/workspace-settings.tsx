import { useMutation, useQueryClient } from '@tanstack/react-query'

import { changeWorkspaceSettings, type Workspace } from '../lib/api'
import { Switch } from '../ui/choice'
import { Dialog } from '../ui/dialog'
import { ErrorText } from '../ui/feedback'

type Props = { workspace: Workspace; isOpen: boolean; onOpenChange: (open: boolean) => void }

/** What a workspace's admins decide for everyone in it. */
export function WorkspaceSettings({ workspace, isOpen, onOpenChange }: Props) {
  const queryClient = useQueryClient()
  const change = useMutation({
    mutationFn: (draftDescriptions: boolean) =>
      changeWorkspaceSettings(workspace.name, { draft_descriptions: draftDescriptions }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['workspace'] }),
  })

  return (
    <Dialog title="Workspace settings" description={workspace.name} isOpen={isOpen} onOpenChange={onOpenChange}>
      <Switch
        hint="Sends changes to a language model as people edit. Turn off for unreleased problems."
        isSelected={change.isPending ? change.variables : workspace.draft_descriptions}
        isReadOnly={change.isPending}
        onChange={(on) => change.mutate(on)}
      >
        Draft commit descriptions
      </Switch>
      {change.error && <ErrorText>Couldn't save this: {change.error.message}</ErrorText>}
    </Dialog>
  )
}
