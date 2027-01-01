import type { Project, StorageAdapter } from "../shared/storage/types"
import type { BuildQueue } from "./build-queue"

export interface PushedWork {
  /**
   * Runs `fetch`, which brings the project's branches up to date from GitHub,
   * then builds every branch that was pushed to since the last look, and
   * removes the build of every branch that is gone.
   *
   * This is how a push is found when GitHub can't reach the server, and how one
   * is found again that was waiting when the server restarted. A push GitHub did
   * tell the server about is already known by then and is not built twice.
   */
  look(project: Project, fetch: () => Promise<void>): Promise<void>
}

/** One name for a repo. GitHub's names ignore case. */
export const repoKey = ({ owner, name }: { owner: string; name: string }): string => `${owner}/${name}`.toLowerCase()

/** Whether a project is still connected to the repo a push was made to. */
export function sameRepo(project: Project | null, repo: { owner: string; name: string } | null): boolean {
  const now = project?.repoConfig
  return !!now && !!repo && repoKey(now) === repoKey(repo)
}

const NEWEST = "newest"

export function createPushedWork(deps: {
  storage: StorageAdapter
  /** Read each time: connecting GitHub replaces the queue. */
  queue: () => Pick<BuildQueue, "startFromPush" | "pendingCommits" | "removeBranch"> | undefined
  /** GitHub's branches as of the last fetch. */
  branches: (projectId: string) => Promise<{ branch: string; sha: string }[]>
}): PushedWork {
  const { storage } = deps

  /**
   * The newest push the server knows about, for each branch: the waiting one,
   * or else the last one it built. `NEWEST` waits for whatever is newest.
   */
  const knownPushes = async (projectId: string): Promise<Map<string, string | null>> => {
    const branches = await storage.listProjectBranches(projectId)
    const waiting = deps.queue()?.pendingCommits(projectId) ?? new Map<string, string | null>()
    return new Map([
      ...branches.map((b) => [b.branch, b.lastPushSha] as const),
      ...[...waiting].map(([branch, sha]) => [branch, sha ?? NEWEST] as const),
    ])
  }

  return {
    async look(project, fetch) {
      const { id, repoConfig: repo } = project
      const before = await knownPushes(id)
      await fetch()
      const onGitHub = await deps.branches(id)
      const queue = deps.queue()
      const now = await storage.getProject(id)
      if (!queue || !now?.repoConfig || !sameRepo(now, repo)) return
      const main = now.repoConfig.branch
      const known = await knownPushes(id)
      const waiting = queue.pendingCommits(id)
      /** GitHub sent a push while this was fetching. It is newer than what was fetched, or the same. */
      const justPushed = (branch: string) => known.get(branch) !== before.get(branch)

      // The branches a repo already had are noted once. A later push builds
      // them, or somebody who opens one. The main branch is built at once.
      const connecting = !(await storage.hasStartingBranches(id))
      if (connecting) {
        await storage.recordStartingBranches(
          id,
          onGitHub.filter(({ branch }) => branch !== main && !justPushed(branch) && !waiting.has(branch)),
        )
      }

      const pushed = onGitHub.filter(
        ({ branch, sha }) =>
          (branch === main || !connecting) &&
          known.get(branch) !== sha &&
          known.get(branch) !== NEWEST &&
          !justPushed(branch),
      )
      // The main branch takes the first free slot.
      pushed.sort((a, b) => Number(b.branch === main) - Number(a.branch === main))
      for (const { branch, sha } of pushed) {
        await queue.startFromPush(id, {
          branch,
          commitSha: sha,
          // GitHub's branches don't say who pushed.
          startedByUserId: null,
          stillWanted: (p) => sameRepo(p, repo),
        })
      }

      const there = new Set(onGitHub.map((b) => b.branch))
      for (const branch of known.keys()) {
        if (branch !== main && !there.has(branch) && !justPushed(branch)) await queue.removeBranch(id, branch)
      }
    },
  }
}
