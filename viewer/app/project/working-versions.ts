"use client"

import { useEffect, useState } from "react"
import { formatRelativeTime } from "@/lib/relative-time"
import { syncProblemText, type SyncProblem, type SyncProblemText } from "@/lib/sync-problem"
import type { PushedLine } from "../../server/serve/branch-address"
import { duration } from "../../server/serve/memory-wait"
import type { PausedFor } from "../../server/serve/process-state"

/** The id stays the same while a computer goes on reporting the same problem. */
export type VersionProblem = SyncProblem & { id: string }

/** One working version, as `GET /api/v1/projects/:id/working-versions/stream` sends it. */
export interface WorkingVersionSummary {
  id: string
  branch: string
  owner: { id: string; name: string }
  uncommittedFiles: number
  unpushedCommits: number
  commitsToPull: number
  updatedAt: string
  /** One for each computer whose sync has a problem, the newest first. */
  problems: VersionProblem[]
  process: { state: string }
  waitingForMemory: boolean
  /** Null when it isn't paused, and when the server doesn't know why. */
  pausedFor: PausedFor | null
  installFailed: { showing: string } | null
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`

export function describeChanges(version: Pick<WorkingVersionSummary, "uncommittedFiles" | "unpushedCommits" | "commitsToPull">): string {
  const parts: string[] = []
  if (version.uncommittedFiles > 0) parts.push(count(version.uncommittedFiles, "uncommitted file"))
  if (version.unpushedCommits > 0) parts.push(count(version.unpushedCommits, "unpushed commit"))
  if (version.commitsToPull > 0) parts.push(`${count(version.commitsToPull, "commit")} to pull`)
  return parts.join(", ")
}

/** For the menu, which has room for a few words. The note on the page has the rest. */
const SHORT_PROBLEMS: Record<string, string> = {
  conflict: "Sync is paused",
  "needs-choice": "Sync is paused",
  paused: "Sync is paused",
  refused: "The last sync was refused",
  busy: "The last sync didn't finish",
}

/** What the menu says about the reader's own work: what is wrong with the sync, or what is not on GitHub yet. */
export function versionSummary(version: WorkingVersionSummary): string {
  const [newest] = version.problems
  if (newest) return SHORT_PROBLEMS[newest.state] ?? "The last sync failed"
  return describeChanges(version) || "No changes yet"
}

/** What the menu says about the last push of a branch, or about the last upload. */
export function pushedText({ branch, state, pushedAt }: PushedLine): string {
  switch (state) {
    case "building":
      return "Building now"
    case "waiting":
      return "Waiting for its turn to build"
    case "failed":
      return "The build failed"
    case "none":
      return "Not built yet"
    case "built":
      return `${branch === null ? "Uploaded" : "Pushed"} ${formatRelativeTime(pushedAt ?? "")}`.trimEnd()
  }
}

function pausedText(pausedFor: PausedFor | null): string {
  if (pausedFor === null) return "Paused. Reload to start."
  const why = pausedFor === "memory" ? "another prototype needed the memory" : `nobody used it for ${duration(pausedFor.unusedMs)}`
  return `Paused, because ${why}. Reload to start it again.`
}

/** What the page should say about this version, or null when there is nothing to say. */
export function versionNotice(
  version: WorkingVersionSummary,
  time: (iso: string) => string,
  { frameSaysStarting = false, closed = [] }: {
    /** The page in the prototype's place says that it starts. */
    frameSaysStarting?: boolean
    /** The ids of the problems whose note the reader closed. */
    closed?: readonly string[]
  } = {},
): string | (SyncProblemText & { id: string }) | null {
  // The page in the prototype's place says that it waits for memory, and counts down to the next try.
  if (!version.waitingForMemory) {
    if (version.installFailed) {
      return `Couldn't install the latest packages. Showing the version from ${time(version.installFailed.showing)}.`
    }
    // The page that says it is also what starts a paused one.
    if (version.process.state === "stopped" && !frameSaysStarting) return pausedText(version.pausedFor)
    if (version.process.state === "starting" && !frameSaysStarting) return "Starting"
    if (version.process.state === "crashed") return "This version isn't running."
  }
  const problem = version.problems.find(({ id }) => !closed.includes(id))
  return problem ? { id: problem.id, ...syncProblemText(problem, "page") } : null
}

export interface WorkingVersionList {
  versions: WorkingVersionSummary[]
  /** Why this project can't have any here, in the server's words. */
  unavailable: string | null
  /** What the project's own link shows. */
  main: PushedLine
  /** The other pushed branches this person can open. */
  branches: (PushedLine & { branch: string })[]
}

/**
 * The reader's own versions in this project. Null until the first answer, and
 * for people who can't open the project.
 *
 * With `follow` off it asks once and hangs up. Over plain HTTP a browser
 * allows about six open connections to one address, all tabs together, and the
 * project page already holds two. Only an open menu needs a third.
 */
export function useWorkingVersions(projectId: string, follow = true): WorkingVersionList | null {
  const [versions, setVersions] = useState<WorkingVersionList | null>(null)
  useEffect(() => {
    if (typeof EventSource === "undefined") return
    const source = new EventSource(`/api/v1/projects/${encodeURIComponent(projectId)}/working-versions/stream`)
    source.addEventListener("versions", (event) => {
      setVersions(JSON.parse((event as MessageEvent<string>).data) as WorkingVersionList)
      if (!follow) source.close()
    })
    return () => source.close()
  }, [projectId, follow])
  return versions
}
