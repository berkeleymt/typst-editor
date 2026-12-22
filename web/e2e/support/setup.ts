/** Builds the app and starts what it depends on, before any test runs. */
import { execFileSync } from 'node:child_process'

import { OIDC_URL, ROOT, until } from './server.ts'

export default async function setup() {
  const run = (cwd: string, command: string, ...args: string[]) =>
    execFileSync(command, args, { cwd: `${ROOT}/${cwd}`, stdio: 'inherit' })

  run('.', 'docker', 'compose', '--profile', 'e2e', 'up', '-d', '--wait', 'postgres', 'dex-e2e')
  run('web', 'pnpm', 'build')
  run('server', 'cargo', 'build', '--locked')
  await until(`${OIDC_URL}/.well-known/openid-configuration`)
}
