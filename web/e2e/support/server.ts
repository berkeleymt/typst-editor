/** The real server, with a database, clones and git remotes of its own. */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
export const APP_URL = 'http://localhost:3100'
export const OIDC_URL = 'http://localhost:5557'
const DATABASE = 'typst_e2e'

export async function until(url: string, stopped = () => false) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && !stopped()) {
    if (await fetch(url).then((r) => r.ok, () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${url} did not come up`)
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Outsider', '-c', 'user.email=outsider@localhost', ...args], { cwd })

function psql(database: string, ...commands: string[]) {
  execFileSync(
    'docker',
    [
      ...['compose', 'exec', '-T', 'postgres', 'psql', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'typst', '-d', database],
      ...commands.flatMap((command) => ['-c', command]),
    ],
    { cwd: ROOT, stdio: ['ignore', 'ignore', 'pipe'] },
  )
}

export class Server {
  private readonly dir = mkdtempSync(join(tmpdir(), 'typst-e2e-'))
  readonly log = join(this.dir, 'server.log')
  private readonly secretKey = randomBytes(32).toString('base64')
  private process: ChildProcess | null = null

  constructor() {
    psql('postgres', `DROP DATABASE IF EXISTS ${DATABASE} WITH (FORCE)`, `CREATE DATABASE ${DATABASE}`)
  }

  async start() {
    if (await fetch(APP_URL).then(() => true, () => false)) throw new Error(`something is already running on ${APP_URL}`)
    const log = openSync(this.log, 'a')
    const child = spawn(join(ROOT, 'server/target/debug/typst-editor'), {
      stdio: ['ignore', log, log],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BIND: '[::]:3100',
        PUBLIC_URL: APP_URL,
        STATIC_DIR: join(ROOT, 'web/dist'),
        DATABASE_URL: `postgres://typst:typst@localhost:5432/${DATABASE}`,
        OIDC_ISSUER: OIDC_URL,
        OIDC_CLIENT_ID: 'typst',
        OIDC_CLIENT_SECRET: 'dev-secret',
        SECRET_KEY: this.secretKey,
        DATA_DIR: join(this.dir, 'data'),
        GIT_REMOTE_BASE: `${this.dir}/remotes/`,
        ADMIN_GROUP: 'authors',
        STAFF_GROUP: 'authors',
        SYNC_INTERVAL_SECS: '1',
      },
    })
    closeSync(log)
    this.process = child
    await until(`${APP_URL}/healthz`, () => child.exitCode !== null)
  }

  /** Stops it the hard way, as a crash would: nothing gets a chance to be saved. */
  async kill() {
    const child = this.process
    this.process = null
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }

  /** A git remote holding `files`, standing in for the GitHub repository `repo`. */
  createRemote(repo: string, files: Record<string, string>) {
    const work = this.workTree(repo)
    mkdirSync(work, { recursive: true })
    git(work, 'init', '-q', '-b', 'main')
    git(work, 'init', '-q', '--bare', '-b', 'main', this.remote(repo))
    git(work, 'remote', 'add', 'origin', this.remote(repo))
    this.push(repo, files)
  }

  /** Pushes these files to the repository from outside the editor; `null` deletes one. */
  push(repo: string, files: Record<string, string | null>) {
    const work = this.workTree(repo)
    if (git(work, 'ls-remote', 'origin', 'main').length > 0) git(work, 'pull', '-q', 'origin', 'main')
    for (const [path, content] of Object.entries(files)) {
      if (content === null) {
        rmSync(join(work, path))
        continue
      }
      mkdirSync(dirname(join(work, path)), { recursive: true })
      writeFileSync(join(work, path), content)
    }
    git(work, 'add', '-A')
    git(work, 'commit', '-q', '-m', `Change ${Object.keys(files).join(', ')}`)
    git(work, 'push', '-q', 'origin', 'main')
  }

  /**
   * Gives everyone but the person who made the workspace this role in it, or none.
   * Directly in the database, because nothing in the app does this yet.
   */
  setOthersRole(workspace: string, role: 'view' | 'edit' | null) {
    const theirs = `subject_type = 'group' AND workspace_id = (SELECT id FROM workspaces WHERE name = '${workspace}')`
    // Without a role, theirs goes to a group nobody is in, so that it can be given back.
    const change = role ? `role = '${role}', subject = replace(subject, 'was:', '')` : "subject = 'was:' || subject"
    psql(DATABASE, `UPDATE workspace_roles SET ${change} WHERE ${theirs}`)
  }

  /** Makes a branch at the head of `main`, outside the editor. */
  createBranch(repo: string, name: string) {
    git(this.remote(repo), 'branch', name, 'main')
  }

  /** Pushes a commit with these files to a new branch that starts at the head of `main`. */
  pushBranch(repo: string, name: string, files: Record<string, string>) {
    const start = git(this.remote(repo), 'rev-parse', 'main').toString().trim()
    this.push(repo, files)
    git(this.remote(repo), 'branch', name, 'main')
    git(this.remote(repo), 'update-ref', 'refs/heads/main', start)
    const work = this.workTree(repo)
    git(work, 'fetch', '-q', 'origin')
    git(work, 'reset', '-q', '--hard', start)
  }

  deleteBranch(repo: string, name: string) {
    git(this.remote(repo), 'branch', '-D', name)
  }

  /** Force-pushes `main` back to before its newest commit. */
  dropNewestCommit(repo: string) {
    git(this.remote(repo), 'update-ref', 'refs/heads/main', 'main~1')
  }

  /** The message of the newest commit on the default branch. */
  newestMessage(repo: string): string {
    return git(this.remote(repo), 'log', '-1', '--format=%B', 'main').toString()
  }

  /** The file as it is on the repository's `main`. */
  read(repo: string, path: string): string {
    return git(this.remote(repo), 'show', `main:${path}`).toString()
  }

  /** Every file on the repository's `main`. */
  list(repo: string): string[] {
    return git(this.remote(repo), 'ls-tree', '-r', '--name-only', 'main').toString().trim().split('\n')
  }

  private remote(repo: string) {
    return join(this.dir, 'remotes', repo)
  }

  private workTree(repo: string) {
    return join(this.dir, 'work', repo)
  }

  async dispose() {
    await this.kill()
    rmSync(this.dir, { recursive: true, force: true })
  }
}
