/**
 * Which failed deployment the reader closed the banner for, remembered in
 * this browser.
 *
 * One entry per project, holding the deployment's id. A later failure has a
 * different id, so it is not covered by the old answer and shows again.
 *
 * Storage can be blocked (a privacy setting, or a full quota). Both functions
 * then do nothing, and the review page's own state keeps the banner closed
 * until the reload.
 */
const keyFor = (projectId: string): string => `desde-viewer:dismissed-failure:${projectId}`

export function readDismissedFailure(projectId: string): string | null {
  if (typeof window === "undefined") return null
  try {
    return window.localStorage.getItem(keyFor(projectId))
  } catch {
    return null
  }
}

export function saveDismissedFailure(projectId: string, deploymentId: string): void {
  try {
    window.localStorage.setItem(keyFor(projectId), deploymentId)
  } catch {
    // Closed for this visit only.
  }
}
