"use client"

import { useEffect, useState } from "react"
import { formatRelativeTime } from "@/lib/relative-time"
import type { PushedLine } from "../../server/serve/branch-address"

/** One working version, as `GET /api/v1/projects/:id/working-versions/stream` sends it. */
export interface WorkingVersionSummary {
  id: string
  branch: string
  owner: { id: string; name: string }
  uncommittedFiles: number
  unpushedCommits: number
  commitsToPull: number
  updatedAt: string
  problem: { state: string; files: string[]; detail: string } | null
  process: { state: string }
  waitingForMemory: boolean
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

const PROBLEMS: Record<string, string> = {
  conflict: "Sync is paused: the same place changed on both sides",
  "needs-choice": "Sync is paused: waiting for a choice in Claude Code",
  paused: "Sync is paused: a git step is half done on the laptop",
  refused: "The last sync was refused",
  busy: "The last sync did not finish",
  crashed: "The last sync failed on the owner's computer",
}

const problemText = (state: string): string => PROBLEMS[state] ?? "The last sync did not finish"

/** What the menu says about the reader's own work: what is wrong with the sync, or what is not on GitHub yet. */
export function versionSummary(version: WorkingVersionSummary): string {
  if (version.problem) return problemText(version.problem.state).replace(/:.*/, "")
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

/** What the page should say about this version, or null when there is nothing to say. */
export function versionNotice(version: WorkingVersionSummary, time: (iso: string) => string): string | null {
  // The page in the prototype's place says that it waits for memory, and counts down to the next try.
  if (!version.waitingForMemory) {
    if (version.installFailed) {
      return `Couldn't install the latest packages. Showing the version from ${time(version.installFailed.showing)}.`
    }
    if (version.process.state === "stopped") return "Paused. Reload to start."
    if (version.process.state === "starting") return "Starting"
    if (version.process.state === "crashed") return "This version isn't running."
  }
  if (version.problem) {
    const files = version.problem.files.slice(0, 3).join(", ")
    return `${problemText(version.problem.state)}${files ? ` (${files})` : ""}.`
  }
  return null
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
