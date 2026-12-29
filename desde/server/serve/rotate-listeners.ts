import type { AppDeps } from "../create-app"

/** Best effort, logged: a rotation that fails must not turn a completed change into an error response. */
export async function rotateAllListeners(deps: Pick<AppDeps, "prototypeListeners">): Promise<void> {
  try {
    await deps.prototypeListeners.rotateAll()
  } catch (error) {
    console.error("[viewer] could not rotate the prototype listeners:", error)
  }
}
