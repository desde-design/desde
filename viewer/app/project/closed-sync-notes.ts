/**
 * The sync problems the reader closed the note for, remembered in this
 * browser. One entry per version, with the ids of its problems. A new problem
 * has a new id, so its note shows.
 *
 * Storage can be blocked. The note then stays closed until a reload.
 */
const keyFor = (versionId: string): string => `desde:closed-sync-notes:${versionId}`

export function readClosedSyncNotes(versionId: string): string[] {
  try {
    const saved = typeof window === "undefined" ? null : window.localStorage.getItem(keyFor(versionId))
    return saved === null ? [] : (JSON.parse(saved) as string[])
  } catch {
    return []
  }
}

export function saveClosedSyncNotes(versionId: string, closed: string[]): void {
  try {
    window.localStorage.setItem(keyFor(versionId), JSON.stringify(closed))
  } catch {
    // Closed for this visit only.
  }
}
