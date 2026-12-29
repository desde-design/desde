/**
 * The "a deployment failed" email: what it says, and who gets it.
 *
 * It never carries any of the build log. The log can hold private values and
 * an email cannot be taken back, so this module is given the failed step and
 * the short reason, and is never given the log.
 */

import {
  canReadProject,
  hasProjectManageAuthority,
  loadProjectReadPolicy,
  makeProjectMembership,
} from "../auth/authorize"
import { isLocalOperatorUser } from "../auth/local-operator"
import type { Deployment, Project, StorageAdapter, User } from "../shared/storage/types"
import { branchHref } from "../branches/link"
import { BODY_TEXT, ctaButton, emailShell, escapeHtml } from "../auth/email"
import { headerSafe } from "../comments/mention-email"

export interface DeploymentFailedEmailInput {
  deploymentId: string
  projectName: string
  projectSlug: string
  /** The build step that failed, or `null` when none was running. */
  failedStep: string | null
  failureReason: string | null
  commitMessage: string | null
  commitSha: string | null
  /** `null` for an uploaded build. */
  branch: string | null
  /** The branch the project's own link shows. */
  mainBranch: string | null
  /** Whether an earlier version of the same branch is still being served. */
  hasLiveVersion: boolean
  /** The Viewer's own origin, with no path. */
  baseUrl: string
}

function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** "The install step failed.", plus the reason when it says more than that. */
function whatFailed(step: string | null, reason: string | null): string {
  if (!step) return asSentence(reason ?? "The build failed")
  const stepFailed = `The ${step.toLowerCase()} step failed.`
  if (!reason || reason.toLowerCase() === `${step.toLowerCase()} failed`) return stepFailed
  return `${stepFailed} ${asSentence(reason)}`
}

function versionLine(input: DeploymentFailedEmailInput): string | null {
  if (input.commitMessage) return `Version: "${input.commitMessage}"`
  if (input.commitSha) return `Version: ${input.commitSha.slice(0, 7)}`
  return null
}

export function deploymentFailedEmail(input: DeploymentFailedEmailInput): { subject: string; html: string } {
  const own = input.branch !== null && input.branch !== input.mainBranch ? input.branch : null
  const path = own ? branchHref(input.projectSlug, own) : `/project/${encodeURIComponent(input.projectSlug)}`
  const url = `${input.baseUrl}${path}?deployment=${encodeURIComponent(input.deploymentId)}`
  const lines = [
    whatFailed(input.failedStep, input.failureReason),
    input.branch ? `Branch: ${input.branch}` : null,
    versionLine(input),
    input.hasLiveVersion ? "The last build that worked is still shown." : "Nothing is built yet.",
  ].filter((line) => line !== null)

  const body = lines
    .map((line, i) => `<p style="${BODY_TEXT}${i > 0 ? "margin-top:12px;" : ""}">${escapeHtml(line)}</p>`)
    .join("\n    ")

  return {
    subject: `Build failed: ${headerSafe(input.projectName)}`,
    html: emailShell(`${body}\n    ${ctaButton(escapeHtml(url), "See the log")}`, url),
  }
}

/**
 * Who to tell: the person who started the deployment, or nobody. Decided when
 * the email is SENT, so a role changed since the deployment started counts.
 *
 * They get it only if they can act on it: an active Admin or Editor who can
 * open the project. There is no fallback to anyone else, because the failure
 * already shows on the review page, the project card and the Builds tab.
 * The built-in local account gets none, because its address cannot receive mail.
 */
export async function deploymentFailureRecipient(
  storage: StorageAdapter,
  deployment: Pick<Deployment, "startedByUserId">,
  project: Project,
): Promise<User | null> {
  const starter = deployment.startedByUserId ? await storage.getUser(deployment.startedByUserId) : null
  if (!starter || starter.status !== "active" || isLocalOperatorUser(starter)) return null
  const ctx = { user: starter, isAdmin: false }
  if (!hasProjectManageAuthority(ctx)) return null
  const canOpen = await canReadProject(
    ctx,
    project,
    makeProjectMembership(storage),
    await loadProjectReadPolicy(storage),
  )
  return canOpen ? starter : null
}
