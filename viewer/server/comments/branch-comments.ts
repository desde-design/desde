import { canReadProject, loadProjectReadPolicy, makeProjectMembership, type ReadContext } from "../auth/authorize"
import { projectAtBranch, withBranchAccess } from "../serve/branch-address"
import type { Project, StorageAdapter, StoredComment } from "../storage/types"

/** As long as a branch may be when the laptop syncs one. */
const MAX_BRANCH_CHARS = 250

/**
 * Whether a comment shows on the main branch. A comment from a deleted branch
 * does, so that it isn't lost. So does each one in a project without a repo,
 * which has no other place to show it.
 */
export function showsOnMain(comment: Pick<StoredComment, "branch" | "isBranchDeleted">, project: Project): boolean {
  const main = project.repoConfig?.branch
  return comment.branch === null || comment.isBranchDeleted || main === undefined || comment.branch === main
}

export interface CommentAccess {
  /**
   * The branch a new comment is stored with when `branch` is open: `null` for
   * the main one. `undefined` is "not found": this person can't open it.
   */
  openBranch(branch: string | undefined): Promise<string | null | undefined>
  mayRead(comment: StoredComment): Promise<boolean>
  /** The comments made on `branch`, as `openBranch` answered it. Every branch has its own, and the main one too. */
  list(branch: string | null): Promise<StoredComment[]>
}

/**
 * What one person may do with the comments of a project they can read.
 *
 * Everyone who can open a branch reads its comments. Nobody but its owner can
 * open a branch that was never pushed, so only its author reads a comment there.
 */
export async function commentAccess(
  storage: StorageAdapter,
  ctx: Pick<ReadContext, "user" | "isAdmin">,
  project: Project,
): Promise<CommentAccess> {
  const main = project.repoConfig?.branch
  const mayOpenBranches = await canReadProject(
    ctx,
    withBranchAccess(project),
    makeProjectMembership(storage),
    await loadProjectReadPolicy(storage),
  )
  const asked = new Map<string, Promise<boolean>>()
  /** Asked once for each branch: a list can hold hundreds of comments of one. */
  const isPushed = (branch: string): Promise<boolean> => {
    const answer = asked.get(branch) ?? projectAtBranch(storage, project, branch).then((found) => found !== null)
    asked.set(branch, answer)
    return answer
  }

  const mayRead = async (comment: StoredComment) => {
    if (comment.branch === null) return true
    if (!mayOpenBranches) return false
    if (comment.isBranchDeleted || (await isPushed(comment.branch))) return true
    return ctx.user !== null && comment.author.uid === `user:${ctx.user.id}`
  }

  return {
    mayRead,
    async openBranch(branch) {
      if (branch === undefined || main === undefined || branch === main) return null
      if (!mayOpenBranches || branch === "" || branch.length > MAX_BRANCH_CHARS) return undefined
      // A branch the server doesn't know can still be this person's own, on their laptop.
      return ctx.user !== null || (await isPushed(branch)) ? branch : undefined
    },
    async list(branch) {
      const here = (await storage.listComments(project.id)).filter((c) =>
        branch === null ? showsOnMain(c, project) : c.branch === branch,
      )
      const readable = await Promise.all(here.map(mayRead))
      return here.filter((_, i) => readable[i])
    },
  }
}
