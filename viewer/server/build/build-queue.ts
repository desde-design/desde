/**
 * Serializes builds and owns a build's lifecycle against storage.
 *
 * Why serialize at all: two concurrent builds of the same project race on
 * `activeDeploymentId`, and the loser silently becomes the live deployment
 * depending on which finishes second. Beyond correctness, an unbounded fleet
 * of `npm ci` processes is the easiest way to take the host down.
 *
 * A person is REFUSED while a build runs (`start`): someone who clicks twice
 * wants one build, not two sequential ones, and the in-flight deployment id
 * in the refusal lets them watch the build that already exists.
 *
 * A push WAITS (`startFromPush`), because there is nobody to tell. Refusing it
 * left the project behind its branch, with nothing on screen to say so. Only
 * the newest push per project waits, so a run of pushes does not build every
 * commit on the way to the last. Waiting lives in memory: a restart forgets it.
 */
import { rm, stat } from "node:fs/promises"
import type { Project, StorageAdapter } from "../storage/types"
import type { AssetStore } from "../assets/types"
import { INTERRUPTED_DEPLOYMENT_REASON, MAX_BUILD_LOG_BYTES } from "../storage/log-append"
import { withProjectLock } from "../project-locks"
import { checkoutDirFor, pruneSupersededCheckouts } from "./checkouts"
import { pruneSupersededDeploymentAssets } from "./publish-output"
import type { BuildResult, BuildRunner } from "./types"

// Re-exported for this module's own callers — see `log-append.ts` for why
// the constant itself lives there now (fix wave 10, item 4).
export { MAX_BUILD_LOG_BYTES }

/**
 * Hard cap on TOTAL concurrent builds across every project, not just this
 * one (K01). The per-project check below (`inFlight.get(projectId)`) stops
 * the SAME project from racing itself, but nothing stopped a webhook push to
 * a repo wired to a dozen projects — or a dozen owners clicking "Build"
 * within the same minute — from spawning a `git clone` + `npm ci` + bundler
 * child PER PROJECT, all at once, in this single Node process that is also
 * serving the API and every SSE stream on the same event loop. 2 is
 * deliberately small: a real `npm ci && vite build` can spike well past a
 * few hundred MB of RSS on its own, so even two concurrent worst-case builds
 * is already a meaningful resource commitment — this buys "my build and
 * someone else's don't have to fully serialize," not headroom for a fleet.
 */
export const MAX_GLOBAL_CONCURRENT_BUILDS = 2

/** For a failure with no reason of its own. The detail is in the server log. */
const UNEXPECTED_FAILURE_REASON = "Build failed unexpectedly"

export class BuildInProgressError extends Error {
  constructor(public readonly deploymentId: string) {
    super("A build is already running for this project")
    this.name = "BuildInProgressError"
  }
}

/** Thrown by `start()` when `MAX_GLOBAL_CONCURRENT_BUILDS` are already running, regardless of project. */
export class BuildQueueFullError extends Error {
  constructor() {
    super(`No more than ${MAX_GLOBAL_CONCURRENT_BUILDS} builds may run at once. Try again shortly.`)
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
   * stop whatever is running out of it first. Wired starting Task 8; safe to
   * leave unset until then — `pruneSupersededCheckouts` treats it as a no-op.
   */
  beforeCheckoutRemove?: (deploymentId: string) => Promise<void>
  /**
   * Called after a superseded checkout is actually removed, so the process
   * manager can drop the permanent map entry `beforeCheckoutRemove`'s
   * `retire()` left behind for that id. Without this, every deployment
   * `pruneSupersededCheckouts` has ever pruned keeps a live entry forever
   * (codex round 3, item 4).
   */
  afterCheckoutRemove?: (deploymentId: string) => Promise<void>
  /**
   * Called before a superseded deployment's assets are deleted, whatever
   * it was built as; `server/index.ts` passes the listener registry's
   * `closeForDeployment`, so a loopback listener pinned to that deployment
   * stops holding one of the fixed range's ports (codex round 32).
   */
  beforeAssetsRemove?: (deploymentId: string) => Promise<void>
  onChange?: (deploymentId: string) => void
  /** Called once per build, after its success or failure is stored. */
  onSettled?: (projectId: string) => void
  /**
   * Whether email can be sent right now. Asked when a build fails, because
   * SMTP can be turned on while the Viewer runs. While it is off, a failure
   * queues nothing: turning email on weeks later must not send the backlog.
   */
  emailConfigured: () => boolean
}

export interface BuildStartOptions {
  /** The commit to build, or `null` for the tip of the connected branch. */
  commitSha: string | null
  /** Who asked for this build. `null` when nobody could be matched. */
  startedByUserId: string | null
}

export interface PushStartOptions extends BuildStartOptions {
  /**
   * Asked again when the build is about to start, because a push can wait for
   * minutes: auto-deploy may be off by then, or another branch connected.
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
  activeDeploymentFor(projectId: string): string | undefined
  /** Aborts every in-flight build and marks its deployment failed. */
  shutdown(): Promise<void>
}

export function createBuildQueue(deps: BuildQueueDeps): BuildQueue {
  const inFlight = new Map<string, { deploymentId: string; controller: AbortController; done: Promise<void> }>()
  /** Projects whose build is being set up. They hold a slot before they are in `inFlight`. */
  const starting = new Set<string>()
  /** The same set-ups as promises, so a shutdown can wait for them. */
  const settingUp = new Set<Promise<string | null>>()
  /** The newest push per project that could not start yet, oldest project first. */
  const waiting = new Map<string, PushStartOptions & { outcome: PushOutcome }>()
  let closed = false

  const slotsTaken = () => new Set([...inFlight.keys(), ...starting]).size

  /**
   * Starts whatever can start now. Runs after a push is added and after every
   * build ends. An entry stays in `waiting` until its build is running, so no
   * ending build can miss it.
   */
  async function startWaiting(): Promise<void> {
    for (const [projectId, push] of waiting) {
      if (closed) return
      if (inFlight.has(projectId) || starting.has(projectId)) continue
      if (slotsTaken() >= MAX_GLOBAL_CONCURRENT_BUILDS) return
      try {
        push.outcome = (await begin(projectId, push, push.stillWanted)) ? "started" : "dropped"
      } catch (err) {
        if (err instanceof BuildInProgressError || err instanceof BuildQueueFullError) continue
        push.outcome = "dropped"
        console.error(`[viewer] could not start the build a push asked for, project ${projectId}:`, err)
      }
      // A newer push may have taken this one's place meanwhile. It stays.
      if (waiting.get(projectId) === push) waiting.delete(projectId)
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
    deploymentId: string,
    input: { reason: string; interrupted: boolean; tailLog?: string; result?: BuildResult },
  ): Promise<void> {
    if (input.tailLog) {
      await deps.storage.appendDeploymentLog(deploymentId, input.tailLog, MAX_BUILD_LOG_BYTES).catch(() => {})
    }
    // The commit, so the failure can be named. Never `buildLog`: the append
    // path wrote it, and passing it here would clobber what was streamed.
    const commit = input.result && resolvedCommit(input.result)
    if (commit && Object.keys(commit).length > 0) {
      await deps.storage.updateDeployment(deploymentId, commit).catch((err) => {
        console.error(`[viewer] could not record the commit of deployment ${deploymentId}:`, err)
      })
    }
    await deps.storage
      .failDeployment(deploymentId, {
        reason: input.interrupted ? INTERRUPTED_DEPLOYMENT_REASON : input.reason,
        notify: !input.interrupted && deps.emailConfigured(),
      })
      .catch((err) => {
        console.error(`[viewer] could not finalize deployment ${deploymentId}:`, err)
      })
    deps.onChange?.(deploymentId)
    deps.onSettled?.(projectId)
  }

  /** The RESOLVED commit, not the requested one: a branch build creates its deployment before the clone knows what it is. */
  function resolvedCommit(result: BuildResult): { commitSha?: string; commitMessage?: string } {
    return {
      ...(result.commitSha ? { commitSha: result.commitSha } : {}),
      ...(result.commitMessage ? { commitMessage: result.commitMessage } : {}),
    }
  }

  /**
   * Removes whatever checkout a build left behind when it did not become the
   * active deployment.
   *
   * A server build's runner moves its checkout under `checkoutsRoot` BEFORE
   * the deployment and project rows are written, so a failure at either write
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
  async function discardCheckout(deploymentId: string): Promise<void> {
    let dir: string
    try {
      dir = checkoutDirFor(deps.checkoutsRoot, deploymentId)
      if (!(await stat(dir).then(() => true, () => false))) return
    } catch (err) {
      console.error(`[viewer] could not locate the checkout for deployment ${deploymentId}:`, err)
      return
    }
    try {
      // Same retire-then-remove-then-forget order `pruneSupersededCheckouts`
      // uses: nothing may spawn a child into a directory mid-delete, and the
      // manager must keep no entry for an id that is gone.
      await deps.beforeCheckoutRemove?.(deploymentId)
      await rm(dir, { recursive: true, force: true })
      await deps.afterCheckoutRemove?.(deploymentId)
    } catch (err) {
      console.error(`[viewer] could not discard the checkout for deployment ${deploymentId}:`, err)
    }
  }

  function begin(...args: Parameters<typeof setUpAndRun>): Promise<string | null> {
    const setUp = setUpAndRun(...args)
    settingUp.add(setUp)
    return setUp.finally(() => settingUp.delete(setUp))
  }

  /** Resolves to the deployment id once it is running, or `null` when `stillWanted` says no. */
  async function setUpAndRun(
    projectId: string,
    { commitSha, startedByUserId }: BuildStartOptions,
    stillWanted?: (project: Project) => boolean,
  ): Promise<string | null> {
    const existing = inFlight.get(projectId)
    if (existing) throw new BuildInProgressError(existing.deploymentId)
    // Checked BEFORE any storage write (K01): a rejected build must never
    // create a deployment row — under a webhook fan-out to many projects,
    // that would itself grow storage unboundedly for builds that never ran.
    if (!starting.has(projectId) && slotsTaken() >= MAX_GLOBAL_CONCURRENT_BUILDS) throw new BuildQueueFullError()

    // Fix wave 10, item 2: only this "does the project still exist, create
    // a deployment row" start is serialized against a concurrent project
    // DELETE (`project-locks.ts`) — the build kicked off below runs
    // OUTSIDE the lock, because it can take minutes and nothing else
    // (including a delete waiting behind it) should have to block for the
    // whole build just because it briefly shared this project's lock.
    starting.add(projectId)
    const begun = await withProjectLock(projectId, async () => {
      // Again, now that nobody else can be here: two starts at the same
      // moment both pass the check above, and the second waited for the lock
      // while the first one's build began.
      const running = inFlight.get(projectId)
      if (running) throw new BuildInProgressError(running.deploymentId)
      const project = await deps.storage.getProject(projectId)
      if (!project) throw new Error("Project not found")
      if (stillWanted && !stillWanted(project)) return null
      const repo = project.repoConfig
      if (!repo) throw new Error("Project has no connected repository")

      if (closed) throw new Error("The build queue is shutting down")
      const deployment = await deps.storage.createDeployment({
        projectId,
        status: "building",
        commitSha,
        startedByUserId,
      })
      const entry = { deploymentId: deployment.id, controller: new AbortController(), done: Promise.resolve() }
      inFlight.set(projectId, entry)
      return { project, repo, deployment, entry }
    }).finally(() => starting.delete(projectId))
    if (!begun) return null
    const { project, repo, deployment, entry } = begun
    const { controller } = entry

    // Buffered so a burst of chunks becomes one write per tick rather than
    // one per line — a chatty `npm ci` otherwise turns into thousands of
    // UPDATEs and starves everything else on the single SQLite connection.
    let buffer = ""
    let flushing: Promise<void> = Promise.resolve()
    /*
      Serialized like `flushing`, and for the same reason: two overlapping
      `updateDeployment` calls are a read-modify-write race, and this one
      would lose a phase rather than a log chunk. Awaited before the
      terminal update below so the final phase list is on disk before the
      deployment flips to deployed/failed.
    */
    let stepWrites: Promise<void> = Promise.resolve()
    const flush = () => {
      if (!buffer) return
      const chunk = buffer
      buffer = ""
      flushing = flushing
        .then(() => deps.storage.appendDeploymentLog(deployment.id, chunk, MAX_BUILD_LOG_BYTES))
        .then(() => deps.onChange?.(deployment.id))
        .catch(() => {})
    }
    const timer = setInterval(flush, 300)

    entry.done = (async () => {
      let builtCommit: string | null = null
      try {
        const result = await deps.runner.run({
          project,
          repo,
          deployment,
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
              .then(() => deps.storage.updateDeployment(deployment.id, { steps }))
              .then(() => deps.onChange?.(deployment.id))
              .catch(() => {})
          },
        })
        builtCommit = result.commitSha
        clearInterval(timer)
        flush()
        await flushing
        await stepWrites
        if (result.ok) {
          await deps.storage.updateDeployment(deployment.id, {
            status: "deployed",
            ...resolvedCommit(result),
            // Always written (even `null`/absent → `null`), same "always
            // record" rule the upload lane follows — see
            // `Deployment.warnings`'s doc comment.
            warnings: result.warnings ?? null,
            serve: result.serve,
            serverStart: result.serverStart,
            serverCwd: result.serverCwd ?? null,
          })
          // The pointer and the durable "went live" stamp, as one change
          // (codex rounds 48 and 49): boot's checkout reconcile keeps a
          // deployed checkout only for a stamped row or the current active
          // deployment, and two writes could fail or be killed in between.
          await deps.storage.activateDeployment(projectId, deployment.id)
          // Here, not after the cleanup below: that can wait on a running
          // prototype to stop, with open pages still showing the failure
          // this deployment just fixed.
          deps.onSettled?.(projectId)
          // S5: the build lane leaked identically to the upload lane —
          // every push-triggered rebuild strands the previous deployment's
          // assets forever. Same asset-only, best-effort sweep as the
          // upload route.
          await pruneSupersededDeploymentAssets(
            deps.storage,
            deps.assets,
            projectId,
            deployment.id,
            deps.beforeAssetsRemove,
          )
          await pruneSupersededCheckouts(
            deps.storage,
            deps.checkoutsRoot,
            projectId,
            deployment.id,
            deps.beforeCheckoutRemove,
            deps.afterCheckoutRemove,
          )
          deps.onChange?.(deployment.id)
        } else {
          await recordFailure(projectId, deployment.id, {
            reason: result.failureReason ?? UNEXPECTED_FAILURE_REASON,
            interrupted: controller.signal.aborted,
            result,
          })
        }
      } catch (err) {
        // A throw here is a runner BUG (its contract is to return a failed
        // result, not reject), or one of the two activation writes above
        // failing. Without this the deployment would sit at `building`
        // forever and the project would be permanently unbuildable, since
        // `inFlight` is only cleared in the finally.
        builtCommit = null
        clearInterval(timer)
        console.error(`[viewer] build queue caught a runner throw for ${deployment.id}:`, err)
        // The discard runs whatever the failure write does: a storage
        // outage that failed the activation fails this write too, and
        // skipping the discard then left the kept checkout on disk to
        // displace a real rollback checkout at the next prune (codex
        // round 25).
        try {
          await recordFailure(projectId, deployment.id, {
            reason: UNEXPECTED_FAILURE_REASON,
            interrupted: controller.signal.aborted,
            tailLog: `\n${UNEXPECTED_FAILURE_REASON}\n`,
          })
        } finally {
          await discardCheckout(deployment.id)
        }
      } finally {
        clearInterval(timer)
        inFlight.delete(projectId)
        // A build of the branch tip can turn out to be the waiting push.
        if (builtCommit && waiting.get(projectId)?.commitSha === builtCommit) waiting.delete(projectId)
        void startWaiting()
      }
    })()

    return deployment.id
  }

  return {
    async start(projectId, opts) {
      try {
        // Never null: only a push passes `stillWanted`.
        return (await begin(projectId, opts)) as string
      } catch (err) {
        // It may have held a slot that a waiting push was refused.
        void startWaiting()
        throw err
      }
    },

    async startFromPush(projectId, opts) {
      if (closed) return "dropped"
      const push = { ...opts, outcome: "waiting" as PushOutcome }
      waiting.set(projectId, push)
      await startWaiting()
      return push.outcome
    },

    activeDeploymentFor(projectId) {
      return inFlight.get(projectId)?.deploymentId
    },

    async shutdown() {
      // Without this a deployment interrupted by a restart stays `building`
      // forever — visible in the UI as a spinner that never resolves, and
      // blocking nothing (the in-memory lock died with the process) so the
      // state is purely misleading.
      closed = true
      waiting.clear()
      // A build being set up is in nobody's list yet, so it would be missed.
      await Promise.allSettled(settingUp)
      const entries = [...inFlight.values()]
      for (const e of entries) e.controller.abort()
      await Promise.allSettled(entries.map((e) => e.done))
    },
  }
}
