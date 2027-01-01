import type { ProjectRepoConfig } from "../storage/types"
import type { GitHubAppClient, Repo } from "./types"

/**
 * The repo as GitHub knows it now, or null when GitHub doesn't say. GitHub
 * forwards an old name only until another repo takes it, so this is asked
 * before every clone and fetch.
 */
export async function findCurrentRepo(app: GitHubAppClient, saved: ProjectRepoConfig): Promise<Repo | null> {
  return app.findRepo(saved.installationId, saved).catch((error: unknown) => {
    console.error("[viewer] could not ask GitHub for a repository's name:", error)
    return null
  })
}
