import * as stylex from '@stylexjs/stylex'
import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { useRouter } from '@tanstack/react-router'

import { logout, meQuery } from '../lib/api'
import { Avatar } from '../ui/avatar'
import { Button } from '../ui/button'
import { Menu } from '../ui/menu'
import { toast } from '../ui/toast'

const styles = stylex.create({ name: { marginInlineStart: 2 } })

/** Who is signed in, and the way out. */
export function AccountMenu() {
  const { data: me } = useSuspenseQuery(meQuery)
  const queryClient = useQueryClient()
  const router = useRouter()
  if (!me) return null

  async function signOut() {
    try {
      await logout()
    } catch (e) {
      toast({ tone: 'bad', title: "Couldn't sign you out", detail: e instanceof Error ? e.message : String(e) })
      return
    }
    queryClient.setQueryData(meQuery.queryKey, null)
    await router.navigate({ to: '/login' })
  }

  return (
    <Menu label="Account" align="end" entries={[{ label: 'Sign out', run: () => void signOut() }]}>
      <Button variant="ghost">
        <Avatar person={{ id: me.id, name: me.name, avatarUrl: me.avatar_url }} />
        <span {...stylex.props(styles.name)}>{me.name}</span>
      </Button>
    </Menu>
  )
}
