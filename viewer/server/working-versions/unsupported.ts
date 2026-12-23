/** Printed when a project has no live version yet, followed by the reason. The server looks for it in the log. */
export const UNSUPPORTED = "[runner] this prototype can't run live yet:"

/** The reason the runner printed, or null when it did not say the project can't run. */
export function unsupportedReason(log: string): string | null {
  const at = log.lastIndexOf(UNSUPPORTED)
  return at < 0 ? null : (log.slice(at + UNSUPPORTED.length).split("\n")[0] ?? "").trim()
}
