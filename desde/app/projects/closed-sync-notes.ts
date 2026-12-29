/**
 * The sync problems the reader closed the note for, remembered in this
 * browser. One entry per version, with the ids of its problems. A new problem
 * has a new id, so its note shows.
 *
 * Storage can be blocked. The note then stays closed until a reload.
 */
const keyFor = (draftId: string): string => `desde:closed-sync-notes:${draftId}`

export function readClosedSyncNotes(draftId: string): string[] {
  try {
    const saved = typeof window === "undefined" ? null : window.localStorage.getItem(keyFor(draftId))
    return saved === null ? [] : (JSON.parse(saved) as string[])
  } catch {
    return []
  }
}

export function saveClosedSyncNotes(draftId: string, closed: string[]): void {
  try {
    window.localStorage.setItem(keyFor(draftId), JSON.stringify(closed))
  } catch {
    // Closed for this visit only.
  }
}
