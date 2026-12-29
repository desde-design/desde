import type { StorageAdapter } from "../shared/storage/types"

/**
 * What a screen needs to say "the latest deployment failed": which one, and
 * how old the version still being served is.
 *
 * Safe for anyone who can read the project, who can see the same in the
 * deployments list. It carries no reason and no starter, which are for
 * managers: the Deployments tab shows those, from a route that does its own
 * check.
 */
export interface BuildFailureView {
  buildId: string
  /** When the live version's deployment was created, or `null` when nothing is live. */
  liveVersionCreatedAt: string | null
}

/**
 * The project's standing failure, or `null` when its latest deployment did
 * not fail.
 *
 * "Latest" is the newest one that has FINISHED. A retry that is still
 * building has not fixed anything yet, so the failure stands until it does.
 *
 * With `branch`, `project` is that branch as `branches/pushed.ts` shows it.
 */
export async function loadBuildFailure(
  storage: StorageAdapter,
  project: { id: string; activeBuildId: string | null },
  branch?: string,
): Promise<BuildFailureView | null> {
  const latest = await storage.getLatestFinishedBuild(project.id, branch)
  if (latest?.status !== "failed") return null
  const live = project.activeBuildId ? await storage.getBuild(project.activeBuildId) : null
  return { buildId: latest.id, liveVersionCreatedAt: live?.createdAt ?? null }
}
