import { cp, mkdir, readdir, rename, rm, stat } from "node:fs/promises"
import { dirname, join, resolve } from "node:path"
import { INTERRUPTED_DEPLOYMENT_REASON } from "../shared/storage/log-append"
import type { Deployment, StorageAdapter } from "../shared/storage/types"
import { supersededDeployments, type RetentionStorage } from "./retention"

/**
 * Where a server deployment's checkout lives: `<dataDir>/checkouts/<id>/`.
 * The id is storage's UUID, but the path is still refused when it is not a
 * single plain segment, so this can never be asked to write outside the root.
 */
export function checkoutDirFor(checkoutsRoot: string, deploymentId: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(deploymentId)) {
    throw new Error(`Refusing a checkout path for deployment id "${deploymentId}"`)
  }
  return resolve(join(checkoutsRoot, deploymentId))
}

/**
 * Moves a finished checkout into place. A rename when the temp dir and the
 * data dir share a filesystem; a copy then delete when they do not (Docker's
 * `/tmp` and `/data` volume usually do not). Replaces whatever was there.
 */
export async function keepCheckout(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true })
  await rm(to, { recursive: true, force: true })
  try {
    await rename(from, to)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
    await cp(from, to, { recursive: true, verbatimSymlinks: true })
    await rm(from, { recursive: true, force: true })
  }
}

/**
 * Removes every checkout under `checkoutsRoot` whose deployment never went
 * live, and answers how many (codex round 33). The runner moves a server
 * build's checkout into place BEFORE the deployment and project rows are
 * written; a Viewer killed between the two leaves a directory, `node_modules`
 * and all, under a row that boot marks `failed` (or under no row at all),
 * and nothing revisited it: `pruneSupersededCheckouts` runs only when that
 * project next activates, which a project nobody builds again never does.
 * `server/index.ts` awaits this at boot, after `markInterruptedBuildsFailed`
 * and after the process manager's orphan reap, so no child can be running
 * out of a directory this removes. Best effort per directory.
 */
export async function reconcileCheckouts(
  storage: Pick<StorageAdapter, "getDeployment" | "getProject" | "updateDeployment">,
  checkoutsRoot: string,
): Promise<number> {
  let names: string[]
  try {
    names = await readdir(checkoutsRoot)
  } catch {
    return 0
  }
  let removed = 0
  for (const name of names) {
    try {
      const dir = checkoutDirFor(checkoutsRoot, name)
      const row = await storage.getDeployment(name)
      if (row !== null && row.status === "deployed" && (await wentLive(storage, row))) continue
      await rm(dir, { recursive: true, force: true })
      removed++
      if (row !== null && row.status === "deployed") {
        // Marked `deployed` but never activated (codex round 43): the Viewer
        // stopped between the two writes. Left as `deployed`, it read as the
        // retained previous checkout at the next prune and displaced the
        // real one.
        await storage.updateDeployment(row.id, {
          status: "failed",
          failureReason: INTERRUPTED_DEPLOYMENT_REASON,
          buildLog: `${row.buildLog}\nThe Viewer stopped before this build went live. Rebuild it.\n`,
        })
      }
    } catch (error) {
      console.error(`[viewer] failed to reconcile the checkout for ${name}:`, error)
    }
  }
  return removed
}

/**
 * Marks failed every `deployed` row that never went live and is not its
 * project's active deployment, and answers how many (codex round 56). A
 * kill between the build queue marking a row deployed and activating it
 * leaves such a row; the sweeps read a `deployed` row without a stamp as
 * an activation still in flight and leave its assets alone, so without
 * this pass those assets stayed for ever. Runs at boot, when nothing can
 * be in flight. Best effort per row.
 */
export async function reconcileActivations(
  storage: Pick<StorageAdapter, "listProjects" | "listDeployments" | "updateDeployment">,
): Promise<number> {
  let marked = 0
  let projects: Awaited<ReturnType<StorageAdapter["listProjects"]>>
  try {
    projects = await storage.listProjects()
  } catch (error) {
    console.error("[viewer] failed to list projects to reconcile activations:", error)
    return 0
  }
  for (const project of projects) {
    try {
      for (const row of await storage.listDeployments(project.id)) {
        if (row.status !== "deployed" || row.activatedAt !== null || row.id === project.activeDeploymentId) continue
        await storage.updateDeployment(row.id, {
          status: "failed",
          failureReason: INTERRUPTED_DEPLOYMENT_REASON,
          buildLog: `${row.buildLog}\nThe Viewer stopped before this build went live. Rebuild it.\n`,
        })
        marked++
      }
    } catch (error) {
      console.error(`[viewer] failed to reconcile activations for project ${project.id}:`, error)
    }
  }
  return marked
}

/**
 * Whether a `deployed` row ever became its project's active deployment: it
 * is the current one, or it carries the `activatedAt` stamp activation
 * writes right after the project's `activeDeploymentId` (codex round 48).
 * Creation order cannot say (round 43's rule): an upload can go live while
 * an older build is still running, and a Viewer killed as that build was
 * marked `deployed` left a row older than the active one that never went
 * live. A row that is active but not yet stamped is a kill between the two
 * activation writes, and it IS live.
 */
async function wentLive(storage: Pick<StorageAdapter, "getProject">, row: Deployment): Promise<boolean> {
  if (row.activatedAt !== null) return true
  const project = await storage.getProject(row.projectId)
  return (project?.activeDeploymentId ?? null) === row.id
}

/**
 * Checkouts carry `node_modules`, so the main branch keeps fewer of them than
 * of built files (`DEPLOYMENT_RETENTION_COUNT` is 5): the one the project
 * opens, and the newest other one that finished.
 */
export const CHECKOUT_RETENTION_COUNT = 2

/**
 * Same shape as `pruneSupersededDeploymentAssets`, and best effort for the
 * same reason. `beforeRemove` lets the process manager stop a process whose
 * directory is about to go; `afterRemove` lets it forget that id entirely once
 * the directory is actually gone.
 *
 * Only a deployment that HAS a checkout is looked at. A failed or a static
 * build has none, and counting it cost the real previous checkout its place
 * (codex rounds 9 and 18). It also keeps `beforeRemove` from running again for
 * every deployment removed before, which left the process manager an entry for
 * each, for good (codex round 3, item 4).
 *
 * And only one that FINISHED can be kept (codex round 13). The runner moves a
 * checkout into place before the rows are written, so a failure there leaves a
 * directory behind that nobody can open.
 */
export async function pruneSupersededCheckouts(
  storage: RetentionStorage,
  checkoutsRoot: string,
  projectId: string,
  beforeRemove?: (deploymentId: string) => Promise<void>,
  afterRemove?: (deploymentId: string) => Promise<void>,
): Promise<void> {
  const unfinished: Deployment[] = []
  let stale: Deployment[]
  try {
    stale = await supersededDeployments(storage, projectId, CHECKOUT_RETENTION_COUNT, async (d) => {
      const present = await stat(checkoutDirFor(checkoutsRoot, d.id)).then(
        () => true,
        () => false,
      )
      if (present && d.status !== "deployed") unfinished.push(d)
      return present && d.status === "deployed"
    })
  } catch (error) {
    console.error(`[viewer] failed to prune checkouts for project ${projectId}:`, error)
    return
  }
  for (const { id } of [...unfinished, ...stale]) {
    const dir = checkoutDirFor(checkoutsRoot, id)
    try {
      await beforeRemove?.(id)
      await rm(dir, { recursive: true, force: true })
      await afterRemove?.(id)
    } catch (error) {
      console.error(`[viewer] failed to prune checkout for deployment ${id}:`, error)
    }
  }
}
