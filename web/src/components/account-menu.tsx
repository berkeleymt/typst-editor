import * as stylex from '@stylexjs/stylex'
import { useSuspenseQuery } from '@tanstack/react-query'

import { logout, meQuery } from '../lib/api'
import { hasUnsentText, SIGNED_OUT } from '../lib/live'
import { Avatar } from '../ui/avatar'
import { Button } from '../ui/button'
import { Menu } from '../ui/menu'
import { toast } from '../ui/toast'

const styles = stylex.create({ name: { marginInlineStart: 2 } })

/** Who is signed in, and the way out. */
export function AccountMenu() {
  const { data: me } = useSuspenseQuery(meQuery)
  if (!me) return null

  async function signOut() {
    if (hasUnsentText() && !window.confirm('Some of your edits haven’t reached the server yet. Sign out and lose them?')) return
    try {
      await logout()
    } catch (e) {
      toast({ tone: 'bad', title: "Couldn't sign you out", detail: e instanceof Error ? e.message : String(e) })
      return
    }
    const tabs = new BroadcastChannel(SIGNED_OUT)
    tabs.postMessage(null)
    tabs.close()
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
