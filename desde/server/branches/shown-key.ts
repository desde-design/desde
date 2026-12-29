/** Why there is no build to show yet. `none`: nothing was pushed since the project was connected. */
export type FirstBuildState = "waiting" | "building" | "failed" | "none"

/** What a project's or a branch's link shows one person. */
export type Shown =
  /** Their own unpushed work. */
  | { kind: "version"; id: string }
  /** The last build, served under `slug`. */
  | { kind: "build"; slug: string; deploymentId: string }
  | { kind: "first-build"; state: FirstBuildState }
  /** Only their own unpushed work, on a server that serves every prototype from one address. */
  | { kind: "no-address" }

/** `Shown` as one word. An open page whose word changes asks for its new content. */
export function shownKey(shown: Shown | null): string {
  if (shown === null) return "none"
  return shown.kind === "first-build" ? `first-build:${shown.state}` : shown.kind
}
