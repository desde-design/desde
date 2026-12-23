import type { RunnerLauncher } from "./runner-launcher"

const UNUSED_FOR_MS = 7 * 24 * 60 * 60_000
const CHECK_EVERY_MS = 6 * 60 * 60_000

/**
 * Deletes the files and packages of working versions nobody used for 7 days.
 * Nothing is lost: the files are in the git store, and the next visit installs again.
 */
export function startPackageCleanup(launcher: Pick<RunnerLauncher, "removeUnused">, now: () => number = Date.now): () => void {
  const run = (): void => {
    launcher.removeUnused(now() - UNUSED_FOR_MS).then(
      (removed) => {
        if (removed.length > 0) console.log(`[viewer] removed the packages of ${removed.length} unused working versions`)
      },
      (error: unknown) => console.error("[viewer] could not remove unused packages:", error),
    )
  }
  run()
  const timer = setInterval(run, CHECK_EVERY_MS)
  timer.unref()
  return () => clearInterval(timer)
}
