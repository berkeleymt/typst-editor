import * as stylex from '@stylexjs/stylex'
import { createFileRoute, redirect } from '@tanstack/react-router'

import { meQuery } from '@/lib/api'

import { LinkButton } from '../ui/button'
import { color, radius, text } from '../ui/tokens.stylex'

const styles = stylex.create({
  screen: { display: 'grid', placeItems: 'center', minHeight: '100svh', padding: 24, backgroundColor: color.window },
  card: {
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 20,
    width: '100%',
    maxWidth: 360,
    padding: 32,
    borderRadius: radius.float,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.panel,
    textAlign: 'center',
  },
  title: { fontSize: text.display, lineHeight: '28px', fontWeight: 600, letterSpacing: '-0.02em' },
  about: { marginTop: 4, color: color.ink2 },
  error: { color: color.bad },
})

type Search = { return_to?: string; error?: string }

export const Route = createFileRoute('/login')({
  validateSearch: (search: Record<string, unknown>): Search => ({
    return_to: typeof search.return_to === 'string' ? search.return_to : undefined,
    error: typeof search.error === 'string' ? search.error : undefined,
  }),
  beforeLoad: async ({ context, search }) => {
    if (await context.queryClient.ensureQueryData(meQuery)) {
      throw redirect({ to: search.return_to ?? '/' })
    }
  },
  component: Login,
})

function Login() {
  const { return_to, error } = Route.useSearch()

  return (
    <main {...stylex.props(styles.screen)}>
      <div {...stylex.props(styles.card)}>
        <div>
          <h1 {...stylex.props(styles.title)}>BMT Typst</h1>
          <p {...stylex.props(styles.about)}>Sign in with the Discord account you use in the BMT server.</p>
        </div>
        {error && (
          <p role="alert" {...stylex.props(styles.error)}>
            Couldn't sign you in: {error}
          </p>
        )}
        <LinkButton variant="primary" size="lg" href={`/auth/login?return_to=${encodeURIComponent(return_to ?? '/')}`}>
          Sign in with Discord
        </LinkButton>
      </div>
    </main>
  )
}
