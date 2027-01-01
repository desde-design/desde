/**
 * Serializes builds and owns a build's lifecycle against storage.
 *
 * Each branch of a project builds one commit at a time. Two builds of one
 * branch would race, and whichever ended last would be the one people see.
 * Different branches can build together, up to `maxBuilds` for the server.
 *
 * A person is REFUSED while their branch builds (`start`): someone who clicks
 * twice wants one build, not two, and the refusal names the build that already
 * runs, so they can watch it.
 *
 * Opening a branch without a build WAITS too (`startFirst`), and is one build
 * for everybody who opens it.
 *
 * A push WAITS (`startFromPush`), because there is nobody to tell. Only the
 * newest push of a branch waits, so a run of pushes does not build every commit
 * on the way to the last. The main branch goes first, then the others in push
 * order. Waiting lives in memory: a restart forgets it, and the next time
 * somebody opens the project the push is found again (`pushed-work.ts`).
 */
import { rm, stat } from "node:fs/promises"
import type { Project, StorageAdapter } from "../shared/storage/types"
import type { AssetStore } from "../shared/assets/types"
import { INTERRUPTED_BUILD_REASON, MAX_BUILD_LOG_BYTES } from "../shared/storage/log-append"
import { withProjectLock } from "../projects"
import { checkoutDirFor, pruneSupersededCheckouts } from "./checkouts"
import { pruneSupersededBuildAssets } from "./publish-output"
import { sameRepo } from "./pushed-work"
import { serverMemory } from "../serve"
import type { BuildResult, BuildRunner } from "./types"

// Re-exported for this module's own callers — see `log-append.ts` for why
// the constant itself lives there now.
export { MAX_BUILD_LOG_BYTES }

/**
 * How many builds run at once, for the whole server and every project in it.
 * An install and a build can take well over a gigabyte together, in the
 * same machine that answers every request, so a server with less than 8 GB
 * runs one at a time.
 *
 * 8 GB as a server is sold: one of "8 GB" reports a little less than 8 GiB,
 * because its kernel keeps some.
 */
export function maxBuildsAtOnce(): number {
  return serverMemory() < 8_000_000_000 ? 1 : MAX_GLOBAL_CONCURRENT_BUILDS
}

export const MAX_GLOBAL_CONCURRENT_BUILDS = 2

/** `Build.failureReason` of a build that was stopped because its branch went away. */
const BRANCH_DELETED_REASON = "The branch was deleted on GitHub before this build finished."

/** The same, for a project that got another repo, or none, while its build ran. */
const REPO_REPLACED_REASON = "The project stopped using this repository before this build finished."

/** A branch name can't hold a space. */
const branchKey = (projectId: string, branch: string): string => `${projectId} ${branch}`

/** For a failure with no reason of its own. The detail is in the server log. */
const UNEXPECTED_FAILURE_REASON = "Build failed unexpectedly"

export class BuildInProgressError extends Error {
  constructor(public readonly buildId: string) {
    super("A build is already running for this branch")
    this.name = "BuildInProgressError"
  }
}

/** Thrown by `start()` when the server already runs as many builds as it can. */
export class BuildQueueFullError extends Error {
  constructor(maxBuilds: number = MAX_GLOBAL_CONCURRENT_BUILDS) {
    super(
      maxBuilds === 1
        ? "Another build is running. Try again shortly."
        : `No more than ${maxBuilds} builds may run at once. Try again shortly.`,
    )
    this.name = "BuildQueueFullError"
  }
}

export interface BuildQueueDeps {
  storage: StorageAdapter
  assets: AssetStore
  runner: BuildRunner
  /** Where a `server`-shaped build's checkout is kept. `<dataDir>/checkouts`. */
  checkoutsRoot: string
  /**
   * Called before a superseded checkout is removed, so a process manager can
   * stop whatever is running out of it first. Safe to
   * leave unset: `pruneSupersededCheckouts` treats it as a no-op.
   */
  beforeCheckoutRemove?: (buildId: string) => Promise<void>
  /**
   * Called after a superseded checkout is actually removed, so the process
   * manager can drop the permanent map entry `beforeCheckoutRemove`'s
   * `retire()` left behind for that id. Without this, every build
   * `pruneSupersededCheckouts` has ever pruned keeps a live entry forever.
   */
  afterCheckoutRemove?: (buildId: string) => Promise<void>
  /**
   * Called before a superseded build's assets are deleted, whatever
   * it was built as; `server/index.ts` passes the listener registry's
   * `closeForBuild`, so a loopback listener pinned to that build
   * stops holding one of the fixed range's ports.
   */
  beforeAssetsRemove?: (buildId: string) => Promise<void>
  onChange?: (buildId: string) => void
  /** Called when a push starts to wait, when a build starts, and once its success or failure is stored. */
  onBuilds?: (projectId: string) => void
  /**
   * Whether email can be sent right now. Asked when a build fails, because
   * SMTP can be turned on while the Viewer runs. While it is off, a failure
   * queues nothing: turning email on weeks later must not send the backlog.
   */
  emailConfigured: () => boolean
  /** Builds at once, for the whole server. See `maxBuildsAtOnce`. */
  maxBuilds?: number
}

export interface BuildStartOptions {
  /** The commit to build, or `null` for the newest one of the branch. */
  commitSha: string | null
  /** Who asked for this build. `null` when nobody could be matched. */
  startedByUserId: string | null
  /** The project's main branch when left out. */
  branch?: string
}

export interface PushStartOptions extends BuildStartOptions {
  branch: string
  /**
   * Asked again when the build is about to start, because a push can wait for
   * minutes: another repo may be connected by then.
   */
  stillWanted: (project: Project) => boolean
}

/** `dropped`: the project is gone, no longer wants it, or could not be read. */
export type PushOutcome = "started" | "waiting" | "dropped"

export interface BuildQueue {
  /** Starts a build. Resolves as soon as it is RUNNING, not when it finishes. */
  start(projectId: string, opts: BuildStartOptions): Promise<string>
  /** Starts a build for a push, or keeps it until one can start. Never throws. */
  startFromPush(projectId: string, opts: PushStartOptions): Promise<PushOutcome>
  /**
   * The same for a branch without a build. It does nothing when the branch has
   * one, or when one is on its way: however often this is asked, and by however
   * many people, there is one build. Never throws.
   */
  startFirst(projectId: string, opts: PushStartOptions): Promise<void>
  /** The build running for one branch, or for any branch of the project. */
  activeBuildFor(projectId: string, branch?: string): string | undefined
  /** Whether a push to this branch waits for its build to start. */
  isWaiting(projectId: string, branch: string): boolean
  /**
   * The commit each waiting push of a project asks for, by branch. `null` is
   * the newest one, also while a build that asked for it runs: which commit
   * that is, is known when it ends.
   */
  pendingCommits(projectId: string): Map<string, string | null>
  /**
   * For a branch that is gone from GitHub: stops its build, and removes what
   * was built. Answers false for the main branch, which always stays.
   */
  removeBranch(projectId: string, branch: string): Promise<boolean>
  /** Aborts every in-flight build and marks its build failed. */
  shutdown(): Promise<void>
}

export function createBuildQueue(deps: BuildQueueDeps): BuildQueue {
  const maxBuilds = deps.maxBuilds ?? MAX_GLOBAL_CONCURRENT_BUILDS
  /** One entry for each branch, under `branchKey`. So are the two below. */
  const inFlight = new Map<
    string,
    { projectId: string; branch: string; commitSha: string | null; buildId: string; controller: AbortController; done: Promise<void> }
  >()
  /** Branches whose build is being set up. They hold a slot before they are in `inFlight`. */
  const starting = new Set<string>()
  /** The same set-ups as promises, so a shutdown can wait for them. */
  const settingUp = new Set<Promise<string | null>>()
  /** The newest push of each branch that could not start yet, oldest branch first. */
  const waiting = new Map<string, PushStartOptions & { projectId: string; main: boolean; outcome: PushOutcome }>()
  let closed = false

  const slotsTaken = () => new Set([...inFlight.keys(), ...starting]).size

  /** The next push that could start: a main branch's before any other. */
  function nextWaiting() {
    const ready = [...waiting].filter(([key]) => !inFlight.has(key) && !starting.has(key))
    return ready.find(([, push]) => push.main) ?? ready[0]
  }

  /**
   * Starts whatever can start now. Runs after a push is added and after every
   * build ends. An entry stays in `waiting` until its build is running, so no
   * ending build can miss it.
   */
  async function startWaiting(): Promise<void> {
    while (!closed && slotsTaken() < maxBuilds) {
      const next = nextWaiting()
      if (!next) return
      const [key, push] = next
      try {
        push.outcome = (await begin(push.projectId, push.branch, push, push.stillWanted)) ? "started" : "dropped"
      } catch (err) {
        // Somebody took the slot or the branch first, and this push waits on.
        if (err instanceof BuildInProgressError || err instanceof BuildQueueFullError) continue
        push.outcome = "dropped"
        console.error(`[viewer] could not start the build a push asked for, project ${push.projectId}:`, err)
      }
      // A newer push may have taken this one's place meanwhile. It stays.
      if (waiting.get(key) === push) waiting.delete(key)
    }
  }

  /**
   * Both ways a build fails end here: the runner returned a failure, or
   * something threw.
   *
   * `interrupted` is the queue's own abort signal. A stopped build looks like
   * an ordinary failed step to the runner, which would report "Install
   * failed" for a prototype with nothing wrong with it, so the reason it
   * gives is replaced and nobody is emailed.
   */
  async function recordFailure(
    projectId: string,
    buildId: string,
    input: { reason: string; interrupted: AbortSignal; tailLog?: string; result?: BuildResult },
  ): Promise<void> {
    const stopped = input.interrupted.aborted
    if (input.tailLog) {
      await deps.storage.appendBuildLog(buildId, input.tailLog, MAX_BUILD_LOG_BYTES).catch(() => {})
    }
    // The commit, so the failure can be named. Never `buildLog`: the append
    // path wrote it, and passing it here would clobber what was streamed.
    const commit = input.result && resolvedCommit(input.result)
    if (commit && Object.keys(commit).length > 0) {
      await deps.storage.updateBuild(buildId, commit).catch((err) => {
        console.error(`[viewer] could not record the commit of build ${buildId}:`, err)
      })
    }
    await deps.storage
      .failBuild(buildId, {
        reason: stopped ? String(input.interrupted.reason) : input.reason,
        notify: !stopped && deps.emailConfigured(),
      })
      .catch((err) => {
        console.error(`[viewer] could not finalize build ${buildId}:`, err)
      })
    deps.onChange?.(buildId)
    deps.onBuilds?.(projectId)
  }

  /** The RESOLVED commit, not the requested one: a branch build creates its build before the clone knows what it is. */
  function resolvedCommit(result: BuildResult): { commitSha?: string; commitMessage?: string } {
    return {
      ...(result.commitSha ? { commitSha: result.commitSha } : {}),
      ...(result.commitMessage ? { commitMessage: result.commitMessage } : {}),
    }
  }

  /**
   * Removes whatever checkout a build left behind when it did not become the
   * active build.
   *
   * A server build's runner moves its checkout under `checkoutsRoot` BEFORE
   * the build and project rows are written, so a failure at either write
   * leaves the directory on disk under a row marked failed. That directory is
   * a few hundred megabytes nothing will ever serve, and until `checkouts.ts`
   * learned to skip unfinished rows it could also be mistaken for the
   * retained previous checkout and cost the last good one.
   *
   * Best effort throughout: this runs on a path that is already failing, and
   * none of it may replace the failure the caller is reporting. `rm` is only
   * reached when there IS a directory, so the common case (a static build, or
   * a failure before the checkout was kept) touches neither hook.
   */
  async function discardCheckout(buildId: string): Promise<void> {
    let dir: string
    try {
      dir = checkoutDirFor(deps.checkoutsRoot, buildId)
      if (!(await stat(dir).then(() => true, () => false))) return
    } catch (err) {
      console.error(`[viewer] could not locate the checkout for build ${buildId}:`, err)
      return
    }
    try {
      // Same retire-then-remove-then-forget order `pruneSupersededCheckouts`
      // uses: nothing may spawn a child into a directory mid-delete, and the
      // manager must keep no entry for an id that is gone.
      await deps.beforeCheckoutRemove?.(buildId)
      await rm(dir, { recursive: true, force: true })
      await deps.afterCheckoutRemove?.(buildId)
    } catch (err) {
      console.error(`[viewer] could not discard the checkout for build ${buildId}:`, err)
    }
  }

  /** Asset files first, then checkouts. Both are best effort. */
  async function prune(projectId: string): Promise<void> {
    await pruneSupersededBuildAssets(deps.storage, deps.assets, projectId, deps.beforeAssetsRemove)
    await pruneSupersededCheckouts(
      deps.storage,
      deps.checkoutsRoot,
      projectId,
      deps.beforeCheckoutRemove,
      deps.afterCheckoutRemove,
    )
  }

  function begin(...args: Parameters<typeof setUpAndRun>): Promise<string | null> {
    const setUp = setUpAndRun(...args)
    settingUp.add(setUp)
    return setUp.finally(() => settingUp.delete(setUp))
  }

  /** Resolves to the build id once it is running, or `null` when `stillWanted` says no. */
  async function setUpAndRun(
    projectId: string,
    branch: string,
    { commitSha, startedByUserId }: BuildStartOptions,
    stillWanted?: (project: Project) => boolean,
  ): Promise<string | null> {
    const key = branchKey(projectId, branch)
    const existing = inFlight.get(key)
    if (existing) throw new BuildInProgressError(existing.buildId)
    // Checked BEFORE any storage write: a rejected build must never
    // create a build row — under a webhook fan-out to many projects,
    // that would itself grow storage unboundedly for builds that never ran.
    if (!starting.has(key) && slotsTaken() >= maxBuilds) throw new BuildQueueFullError(maxBuilds)

    // Only this "does the project still exist, create
    // a build row" start is serialized against a concurrent project
    // DELETE (`projects/locks.ts`) — the build kicked off below runs
    // OUTSIDE the lock, because it can take minutes and nothing else
    // (including a delete waiting behind it) should have to block for the
    // whole build just because it briefly shared this project's lock.
    starting.add(key)
    const begun = await withProjectLock(projectId, async () => {
      // Again, now that nobody else can be here: two starts at the same
      // moment both pass the check above, and the second waited for the lock
      // while the first one's build began.
      const running = inFlight.get(key)
      if (running) throw new BuildInProgressError(running.buildId)
      const project = await deps.storage.getProject(projectId)
      if (!project) throw new Error("Project not found")
      if (stillWanted && !stillWanted(project)) return null
      const repo = project.repoConfig
      if (!repo) throw new Error("Project has no connected repository")

      if (closed) throw new Error("The build queue is shutting down")
      const build = await deps.storage.createBuild({
        projectId,
        branch,
        status: "building",
        commitSha,
        startedByUserId,
      })
      // From here on this push has been dealt with, however its build ends.
      if (stillWanted && commitSha) await deps.storage.setBranchPush(projectId, branch, commitSha)
      const entry = { projectId, branch, commitSha, buildId: build.id, controller: new AbortController(), done: Promise.resolve() }
      inFlight.set(key, entry)
      deps.onBuilds?.(projectId)
      return { project, repo, build, entry }
    }).finally(() => starting.delete(key))
    if (!begun) return null
    const { project, repo, build, entry } = begun
    const { controller } = entry

    // Buffered so a burst of chunks becomes one write per tick rather than
    // one per line — a chatty `npm ci` otherwise turns into thousands of
    // UPDATEs and starves everything else on the single SQLite connection.
    let buffer = ""
    let flushing: Promise<void> = Promise.resolve()
    /*
      Serialized like `flushing`, and for the same reason: two overlapping
      `updateBuild` calls are a read-modify-write race, and this one
      would lose a phase rather than a log chunk. Awaited before the
      terminal update below so the final phase list is on disk before the
      build flips to deployed/failed.
    */
    let stepWrites: Promise<void> = Promise.resolve()
    const flush = () => {
      if (!buffer) return
      const chunk = buffer
      buffer = ""
      flushing = flushing
        .then(() => deps.storage.appendBuildLog(build.id, chunk, MAX_BUILD_LOG_BYTES))
        .then(() => deps.onChange?.(build.id))
        .catch(() => {})
    }
    const timer = setInterval(flush, 300)

    entry.done = (async () => {
      let builtCommit: string | null = null
      try {
        const result = await deps.runner.run({
          project,
          repo,
          build,
          commitSha,
          signal: controller.signal,
          onLog: (chunk) => {
            buffer += chunk.text
          },
          // Written straight through, not buffered like the log. There are
          // four phase boundaries in a build against thousands of log
          // chunks, so the batching that keeps the log off the single
          // SQLite connection would buy nothing here and would risk the
          // final phase never landing if a build ends between flushes.
          onSteps: (steps) => {
            stepWrites = stepWrites
              .then(() => deps.storage.updateBuild(build.id, { steps }))
              .then(() => deps.onChange?.(build.id))
              .catch(() => {})
          },
        })
        builtCommit = result.commitSha
        clearInterval(timer)
        flush()
        await flushing
        await stepWrites
        // Its files are not this project's any more, whichever way it ended.
        const isReplaced = !sameRepo(await deps.storage.getProject(projectId), repo)
        if (isReplaced) controller.abort(REPO_REPLACED_REASON)
        // The newest commit was asked for, and this is the one it was.
        if (!commitSha && result.commitSha && !controller.signal.aborted) {
          await deps.storage.setBranchPush(projectId, branch, result.commitSha)
        }
        if (result.ok && !isReplaced) {
          await deps.storage.updateBuild(build.id, {
            status: "deployed",
            ...resolvedCommit(result),
            // Always written (even `null`/absent → `null`), same "always
            // record" rule the upload lane follows — see
            // `Build.warnings`'s doc comment.
            warnings: result.warnings ?? null,
            serve: result.serve,
            serverStart: result.serverStart,
            serverCwd: result.serverCwd ?? null,
          })
          // The pointer and the durable "went live" stamp, as one change:
          // boot's checkout reconcile keeps a
          // deployed checkout only for a stamped row or the current active
          // build, and two writes could fail or be killed in between.
          await deps.storage.activateBuild(projectId, build.id)
          // Here, not after the cleanup below: that can wait on a running
          // prototype to stop, with open pages still showing the failure
          // this build just fixed.
          deps.onBuilds?.(projectId)
          await prune(projectId)
          deps.onChange?.(build.id)
        } else {
          await recordFailure(projectId, build.id, {
            reason: result.failureReason ?? UNEXPECTED_FAILURE_REASON,
            interrupted: controller.signal,
            result,
          })
          if (isReplaced) await discardCheckout(build.id)
        }
      } catch (err) {
        // A throw here is a runner BUG (its contract is to return a failed
        // result, not reject), or one of the two activation writes above
        // failing. Without this the build would sit at `building`
        // forever and the project would be permanently unbuildable, since
        // `inFlight` is only cleared in the finally.
        builtCommit = null
        clearInterval(timer)
        console.error(`[viewer] build queue caught a runner throw for ${build.id}:`, err)
        // The discard runs whatever the failure write does: a storage
        // outage that failed the activation fails this write too, and
        // skipping the discard then left the kept checkout on disk to
        // displace a real rollback checkout at the next prune.
        try {
          await recordFailure(projectId, build.id, {
            reason: UNEXPECTED_FAILURE_REASON,
            interrupted: controller.signal,
            tailLog: `\n${UNEXPECTED_FAILURE_REASON}\n`,
          })
        } finally {
          await discardCheckout(build.id)
        }
      } finally {
        clearInterval(timer)
        inFlight.delete(key)
        // A build of the newest commit can turn out to be the waiting push.
        if (builtCommit && waiting.get(key)?.commitSha === builtCommit) waiting.delete(key)
        void startWaiting()
      }
    })()

    return build.id
  }

  async function startOrWait(
    projectId: string,
    opts: PushStartOptions,
    { onlyFirst = false }: { onlyFirst?: boolean } = {},
  ): Promise<PushOutcome> {
    const key = branchKey(projectId, opts.branch)
    const main = (await deps.storage.getProject(projectId).catch(() => null))?.repoConfig?.branch === opts.branch
    if (closed) return "dropped"
    // Nothing is awaited between this and `waiting.set`, so of two people at the same moment one gets here second.
    if (onlyFirst && (inFlight.has(key) || starting.has(key) || waiting.has(key))) return "dropped"
    const push = { ...opts, projectId, main, outcome: "waiting" as PushOutcome }
    waiting.set(key, push)
    await startWaiting()
    if (push.outcome === "waiting") {
      // It has been pushed, so it can be opened. Its page says that it waits.
      await deps.storage
        .addProjectBranch(projectId, opts.branch)
        .catch((err) => console.error(`[viewer] could not note a waiting branch, project ${projectId}:`, err))
      deps.onBuilds?.(projectId)
    }
    return push.outcome
  }

  return {
    async start(projectId, opts) {
      try {
        const project = await deps.storage.getProject(projectId)
        if (!project) throw new Error("Project not found")
        const branch = opts.branch ?? project.repoConfig?.branch
        if (branch === undefined) throw new Error("Project has no connected repository")
        // Never null: only a push passes `stillWanted`.
        return (await begin(projectId, branch, opts)) as string
      } catch (err) {
        // It may have held a slot that a waiting push was refused.
        void startWaiting()
        throw err
      }
    },

    startFromPush: (projectId, opts) => startOrWait(projectId, opts),

    async startFirst(projectId, opts) {
      try {
        const isBuilt = (await deps.storage.listBuilds(projectId)).some((build) => build.branch === opts.branch)
        if (!isBuilt) await startOrWait(projectId, opts, { onlyFirst: true })
      } catch (err) {
        console.error(`[viewer] could not start the first build of a branch, project ${projectId}:`, err)
      }
    },

    activeBuildFor(projectId, branch) {
      if (branch !== undefined) return inFlight.get(branchKey(projectId, branch))?.buildId
      return [...inFlight.values()].find((e) => e.projectId === projectId)?.buildId
    },

    isWaiting: (projectId, branch) => waiting.has(branchKey(projectId, branch)),

    pendingCommits(projectId) {
      const running = [...inFlight.values()].filter((build) => build.commitSha === null)
      // A push that waits is newer than the build that runs.
      const pushes = [...running, ...waiting.values()].filter((push) => push.projectId === projectId)
      return new Map(pushes.map((push) => [push.branch, push.commitSha]))
    },

    async removeBranch(projectId, branch) {
      const project = await deps.storage.getProject(projectId)
      if (project?.repoConfig?.branch === branch) return false
      const key = branchKey(projectId, branch)
      waiting.delete(key)
      // A build being set up is not in `inFlight` yet.
      if (starting.has(key)) await Promise.allSettled(settingUp)
      const running = inFlight.get(key)
      running?.controller.abort(BRANCH_DELETED_REASON)
      await running?.done
      await deps.storage.removeProjectBranch(projectId, branch)
      deps.onBuilds?.(projectId)
      await prune(projectId)
      return true
    },

    async shutdown() {
      // Without this a build interrupted by a restart stays `building`
      // forever — visible in the UI as a spinner that never resolves, and
      // blocking nothing (the in-memory lock died with the process) so the
      // state is purely misleading.
      closed = true
      waiting.clear()
      // A build being set up is in nobody's list yet, so it would be missed.
      await Promise.allSettled(settingUp)
      const entries = [...inFlight.values()]
      for (const e of entries) e.controller.abort(INTERRUPTED_BUILD_REASON)
      await Promise.allSettled(entries.map((e) => e.done))
    },
  }
}
