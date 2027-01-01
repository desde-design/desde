/** Why there is no build to show yet. `none`: nobody has built this branch yet. */
export type FirstBuildState = "waiting" | "building" | "failed" | "none"

/**
 * What builds a branch that has no build yet: opening its link, signing in and
 * then opening it, or only the next push. `first-build.ts` decides it.
 */
export type BuiltBy = "opening" | "sign-in" | "push"

/** What a project's or a branch's link shows one person. */
export type Shown =
  /** Their own unpushed work. */
  | { kind: "draft"; id: string }
  /** The last build, served under `slug`. */
  | { kind: "build"; slug: string; buildId: string }
  | { kind: "first-build"; state: Exclude<FirstBuildState, "none"> }
  | { kind: "first-build"; state: "none"; builtBy: BuiltBy }
  /** Only their own unpushed work, on a server that serves every prototype from one address. */
  | { kind: "no-address" }

/** `Shown` as one word. An open page whose word changes asks for its new content. */
export function shownKey(shown: Shown | null): string {
  if (shown === null) return "none"
  return shown.kind === "first-build" ? `first-build:${shown.state}` : shown.kind
}
