import type { Handler } from "../shared/handler"
import type { AppDeps } from "../create-app"
import { branchOf, resolveReadContext } from "../auth/authorize"

const HISTORY = 100

export function createHistoryHandlers(deps: AppDeps) {
  const { workingVersions: versions } = deps

  /**
   * A person's own last changes on a branch, and on the main one without
   * `?branch=`. Everyone else, also an admin, gets the same answer as somebody
   * who never changed anything there.
   */
  const list: Handler<"id"> = async (req, res) => {
    const ctx = await resolveReadContext(deps, req)
    const user = "error" in ctx ? null : ctx.user
    const found = await versions.history(user, String(req.params.id), branchOf(req), HISTORY)
    res.json({
      versionId: found?.versionId ?? null,
      entries: (found?.entries ?? []).map(
        ({ id, commitSha, kind, createdAt, files, said, isStopped }) => ({ id, commitSha, kind, createdAt, files, said, isStopped }),
      ),
    })
  }

  return { list }
}
