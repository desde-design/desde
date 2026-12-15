/**
 * The "a deployment failed" email: what it says, and who gets it.
 *
 * It never carries any of the build log. The log can hold private values and
 * an email cannot be taken back, so this module is given the failed step and
 * the short reason, and is never given the log.
 */

import { canReadProject, loadProjectReadPolicy, makeProjectMembership } from "../auth/authorize"
import { isLocalOperatorUser } from "../auth/local-operator"
import type { Deployment, Project, StorageAdapter, User } from "../storage/types"
import { BODY_TEXT, ctaButton, emailShell, escapeHtml } from "./auth-email"
import { headerSafe } from "./mention-email"

export interface DeploymentFailedEmailInput {
  deploymentId: string
  projectName: string
  projectSlug: string
  /** The build step that failed, or `null` when none was running. */
  failedStep: string | null
  failureReason: string | null
  commitMessage: string | null
  commitSha: string | null
  /** Whether an earlier version is still being served. */
  hasLiveVersion: boolean
  /** The Viewer's own origin, with no path. */
  baseUrl: string
}

function asSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`
}

/** "The install step failed.", plus the reason when it says more than that. */
function whatFailed(step: string | null, reason: string | null): string {
  if (!step) return asSentence(reason ?? "The deployment failed")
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
  const url = `${input.baseUrl}/review/${encodeURIComponent(input.projectSlug)}?deployment=${encodeURIComponent(input.deploymentId)}`
  const lines = [
    whatFailed(input.failedStep, input.failureReason),
    versionLine(input),
    input.hasLiveVersion ? "The previous version is still live." : "Nothing is live yet.",
  ].filter((line) => line !== null)

  const body = lines
    .map((line, i) => `<p style="${BODY_TEXT}${i > 0 ? "margin-top:12px;" : ""}">${escapeHtml(line)}</p>`)
    .join("\n    ")

  return {
    subject: `Deployment failed: ${headerSafe(input.projectName)}`,
    html: emailShell(`${body}\n    ${ctaButton(escapeHtml(url), "See the log")}`, url),
  }
}

/**
 * Who to tell, decided when the email is SENT, so a role changed since the
 * deployment started counts.
 *
 * The person who started it, as long as they can act on it: an active Admin or
 * Editor who can open the project. Otherwise every active Admin. Never the
 * built-in local account, whose address cannot receive mail.
 */
export async function deploymentFailureRecipients(
  storage: StorageAdapter,
  deployment: Pick<Deployment, "startedByUserId">,
  project: Project,
): Promise<User[]> {
  const starter = deployment.startedByUserId ? await storage.getUser(deployment.startedByUserId) : null
  if (
    starter &&
    starter.status === "active" &&
    (starter.role === "admin" || starter.role === "editor") &&
    !isLocalOperatorUser(starter) &&
    (await canReadProject(
      { user: starter, isAdmin: false },
      project,
      makeProjectMembership(storage),
      await loadProjectReadPolicy(storage),
    ))
  ) {
    return [starter]
  }
  return (await storage.listUsers()).filter(
    (user) => user.status === "active" && user.role === "admin" && !isLocalOperatorUser(user),
  )
}
