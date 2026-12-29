/** The real server, with a database, clones and git remotes of its own. */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, cpSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '')
export const OIDC_URL = 'http://localhost:5557'

export async function until(url: string, stopped = () => false) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline && !stopped()) {
    if (await fetch(url).then((r) => r.ok, () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`${url} did not come up`)
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  server.close()
  await once(server, 'close')
  return port
}

const isListening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect(port, '127.0.0.1')
    socket.once('error', () => resolve(false)).once('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })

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

/** One for each of Playwright's workers, `index` counting from 0; `dev/dex-e2e.yaml` lists their addresses. */
export class Server {
  readonly url: string
  private readonly port: number
  private readonly database: string
  private readonly dir = mkdtempSync(join(tmpdir(), 'typst-e2e-'))
  readonly log = join(this.dir, 'server.log')
  private readonly secretKey = randomBytes(32).toString('base64')
  private process: ChildProcess | null = null
  private readonly remotesUrl = `${this.dir}/remotes/`
  private daemon: ChildProcess | null = null

  constructor(index: number) {
    this.port = 3100 + index
    this.url = `http://localhost:${this.port}`
    this.database = `typst_e2e_${index}`
    psql('postgres', `DROP DATABASE IF EXISTS ${this.database} WITH (FORCE)`, `CREATE DATABASE ${this.database}`)
  }

  /** `idleCommit` is after how many seconds files are committed by themselves. */
  async start(app = join(ROOT, 'web/dist'), idleCommit = 300) {
    if (await fetch(this.url).then(() => true, () => false)) throw new Error(`something is already running on ${this.url}`)
    this.daemon ??= await this.takePushes()
    const log = openSync(this.log, 'a')
    const child = spawn(join(ROOT, 'server/target/debug/typst-editor'), {
      stdio: ['ignore', log, log],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BIND: `[::]:${this.port}`,
        PUBLIC_URL: this.url,
        STATIC_DIR: app,
        DATABASE_URL: `postgres://typst:typst@localhost:5432/${this.database}`,
        OIDC_ISSUER: OIDC_URL,
        OIDC_CLIENT_ID: 'typst',
        OIDC_CLIENT_SECRET: 'dev-secret',
        SECRET_KEY: this.secretKey,
        DATA_DIR: join(this.dir, 'data'),
        GIT_REMOTE_BASE: this.remotesUrl,
        XDG_CONFIG_HOME: join(this.dir, 'config'),
        ADMIN_GROUP: 'authors',
        STAFF_GROUP: 'authors',
        SYNC_INTERVAL_SECS: '1',
        IDLE_COMMIT_SECS: String(idleCommit),
      },
    })
    closeSync(log)
    this.process = child
    await until(`${this.url}/healthz`, () => child.exitCode !== null)
  }

  /**
   * Has the server's pushes go through a `git daemon`: unlike a remote that is
   * a folder on the same disk, it runs the repository's hooks. Fetches don't,
   * as every workspace fetches each second and that is too much for a daemon.
   */
  private async takePushes() {
    mkdirSync(this.remotesUrl)
    const port = await freePort()
    const daemon = spawn(
      'git',
      ['daemon', '--reuseaddr', '--export-all', '--enable=receive-pack', '--listen=127.0.0.1', `--port=${port}`, `--base-path=${this.remotesUrl}`],
      // In a group of its own, to stop it together with the processes it starts.
      { stdio: 'ignore', detached: true },
    )
    const deadline = Date.now() + 30_000
    while (!(await isListening(port))) {
      if (daemon.exitCode !== null || Date.now() > deadline) throw new Error('git daemon did not come up')
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    mkdirSync(join(this.dir, 'config/git'), { recursive: true })
    writeFileSync(join(this.dir, 'config/git/config'), `[url "git://127.0.0.1:${port}/"]\n\tpushInsteadOf = ${this.remotesUrl}\n`)
    return daemon
  }

  /** Starts it again with another build of the web app, which differs only in the name of its script. */
  async update() {
    await this.kill()
    const app = join(this.dir, 'updated')
    cpSync(join(ROOT, 'web/dist'), app, { recursive: true })
    const shell = join(app, 'index.html')
    const [, script] = readFileSync(shell, 'utf8').match(/src="\/assets\/([^"]+\.js)"/)!
    const assets = join(app, 'assets')
    renameSync(join(assets, script), join(assets, 'updated.js'))
    const scripts = readdirSync(assets).filter((name) => name.endsWith('.js'))
    for (const file of [shell, ...scripts.map((name) => join(assets, name))]) {
      const before = readFileSync(file, 'utf8')
      if (!before.includes(script)) continue
      writeFileSync(file, before.replaceAll(script, 'updated.js'))
      rmSync(`${file}.br`, { force: true })
    }
    await this.start(app)
  }

  /** Leaves nobody's uncommitted changes. Only while it is stopped. */
  forgetSessions() {
    psql(this.database, 'DELETE FROM edit_sessions')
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
  createRemote(repo: string, files: Record<string, string | Buffer>) {
    const work = this.workTree(repo)
    mkdirSync(work, { recursive: true })
    git(work, 'init', '-q', '-b', 'main')
    git(work, 'init', '-q', '--bare', '-b', 'main', this.remote(repo))
    git(work, 'remote', 'add', 'origin', this.remote(repo))
    this.push(repo, files)
  }

  /** Pushes a commit for each of these sets of files to the repository from outside the editor; `null` deletes a file. */
  push(repo: string, ...commits: Record<string, string | Buffer | null>[]) {
    this.pushTo(repo, 'main', commits)
  }

  /** Commits each of these sets of files on top of `main`, and pushes the last commit as this branch. */
  private pushTo(repo: string, branch: string, commits: Record<string, string | Buffer | null>[]) {
    const work = this.workTree(repo)
    if (git(work, 'ls-remote', 'origin', 'main').length > 0) git(work, 'pull', '-q', 'origin', 'main')
    for (const files of commits) {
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
    }
    git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`)
  }

  /**
   * Gives everyone but the person who made the workspace this role in it, or none.
   * Directly in the database, because nothing in the app does this yet.
   */
  setOthersRole(workspace: string, role: 'view' | 'edit' | null) {
    const theirs = `subject_type = 'group' AND workspace_id = (SELECT id FROM workspaces WHERE name = '${workspace}')`
    // Without a role, theirs goes to a group nobody is in, so that it can be given back.
    const change = role ? `role = '${role}', subject = replace(subject, 'was:', '')` : "subject = 'was:' || subject"
    psql(this.database, `UPDATE workspace_roles SET ${change} WHERE ${theirs}`)
  }

  /** Makes a branch at the head of `main`, outside the editor. */
  createBranch(repo: string, name: string) {
    git(this.remote(repo), 'branch', name, 'main')
  }

  /** Pushes a commit with these files to a new branch that starts at the head of `main`. */
  pushBranch(repo: string, name: string, files: Record<string, string>) {
    this.pushTo(repo, name, [files])
    git(this.workTree(repo), 'reset', '-q', '--hard', 'origin/main')
  }

  deleteBranch(repo: string, name: string) {
    git(this.remote(repo), 'branch', '-D', name)
  }

  /** Force-pushes `main` back to before its newest commit. */
  dropNewestCommit(repo: string) {
    git(this.remote(repo), 'update-ref', 'refs/heads/main', 'main~1')
  }

  /** Makes the repository refuse every push with this message, as branch protection does. */
  refusePushes(repo: string, message: string) {
    this.onPush(repo, `echo '${message}'\nexit 1`)
  }

  /** Makes the repository take its time over every push. */
  holdPushes(repo: string) {
    this.onPush(repo, 'sleep 5')
  }

  /** Has the repository run this shell script before it takes a push. */
  private onPush(repo: string, script: string) {
    mkdirSync(join(this.remote(repo), 'hooks'), { recursive: true })
    writeFileSync(this.pushHook(repo), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  }

  acceptPushes(repo: string) {
    rmSync(this.pushHook(repo))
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

  private pushHook(repo: string) {
    return join(this.remote(repo), 'hooks/pre-receive')
  }

  private workTree(repo: string) {
    return join(this.dir, 'work', repo)
  }

  async dispose() {
    await this.kill()
    if (this.daemon?.exitCode === null) {
      const exited = once(this.daemon, 'exit')
      process.kill(-this.daemon.pid!, 'SIGKILL')
      await exited
    }
    rmSync(this.dir, { recursive: true, force: true })
  }
}
