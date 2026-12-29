import { git, readRef, tryGit } from "../../src/sync/git"

export interface InstallResult {
  ok: boolean
  log: string
}

export interface UpdaterDeps {
  /** The runner's own copy of the repo. */
  files: string
  /** Fetches the working version and returns its commit. */
  fetch: () => Promise<string>
  install: () => Promise<InstallResult>
  startServer: () => Promise<void>
  stopServer: () => Promise<void>
}

export interface RunnerStatus {
  /** The commit whose files are on screen. */
  shown: string | null
  /** When that commit was made. */
  shownAt: string | null
  /** When the dev server was last replaced, or null while it is the first one of this runner. */
  restartedAt: string | null
  installing: boolean
  /** A newer version whose packages could not be installed. */
  failed: { commit: string; log: string } | null
}

export interface Updater {
  /** Brings the files up to date. Calls made while one runs share the next run. */
  update: () => Promise<RunnerStatus>
  status: () => RunnerStatus
}

/** The last commit whose packages are fully installed. Missing while an install runs. */
const INSTALLED = "refs/desde/installed"
const PACKAGE_FILES =
  /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|bun\.lockb?|\.npmrc|\.yarnrc(\.yml)?)$/

export function changesPackages(files: string[]): boolean {
  return files.some((file) => PACKAGE_FILES.test(file))
}

export function createUpdater(deps: UpdaterDeps): Updater {
  const { files } = deps
  let status: RunnerStatus = { shown: null, shownAt: null, restartedAt: null, installing: false, failed: null }
  let serving = false
  let hasStarted = false
  let running: Promise<void> | null = null
  let waiting: Promise<void> | null = null

  const show = async (commit: string): Promise<void> => {
    // Only files that differ are written, so the dev server reloads just those.
    await git(files, ["reset", "--quiet", "--hard", commit])
    status = { ...status, shown: commit, shownAt: await git(files, ["log", "-1", "--format=%cI", commit]) }
  }
  const installFor = async (commit: string): Promise<InstallResult> => {
    // Taken away first: an install that is cut off must not look finished.
    await tryGit(files, ["update-ref", "-d", INSTALLED])
    await show(commit)
    const result = await deps.install()
    if (result.ok) await git(files, ["update-ref", INSTALLED, commit])
    return result
  }

  const run = async (): Promise<void> => {
    const next = await deps.fetch()
    if (serving && (next === status.shown || next === status.failed?.commit)) return
    const good = await readRef(files, INSTALLED)
    const changed = good === null ? [] : (await git(files, ["diff", "--name-only", "-z", good, next])).split("\0")
    if (good !== null && !changesPackages(changed)) {
      await show(next)
      await git(files, ["update-ref", INSTALLED, next])
      status = { ...status, failed: null }
    } else {
      if (serving) await deps.stopServer()
      serving = false
      status = { ...status, installing: true }
      try {
        const result = await installFor(next)
        status = { ...status, failed: result.ok ? null : { commit: next, log: result.log } }
        if (!result.ok) {
          if (good === null) throw new Error(`Couldn't install the packages.\n${result.log}`)
          const back = await installFor(good)
          if (!back.ok) throw new Error(`Couldn't install the packages again.\n${back.log}`)
        }
      } finally {
        status = { ...status, installing: false }
      }
    }
    if (!serving) {
      await deps.startServer()
      serving = true
      if (hasStarted) status = { ...status, restartedAt: new Date().toISOString() }
      hasStarted = true
    }
  }

  const begin = (): Promise<void> => {
    running = run().finally(() => {
      running = null
    })
    return running
  }
  return {
    async update() {
      if (running === null) await begin()
      else {
        waiting ??= running
          .catch(() => undefined)
          .then(() => {
            waiting = null
            return begin()
          })
        await waiting
      }
      return status
    },
    status: () => status,
  }
}
