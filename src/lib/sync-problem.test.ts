import { describe, expect, it } from "vitest"
import { syncProblemText, type SyncProblem } from "./sync-problem"

const problem = (state: string, more: Partial<SyncProblem> = {}): SyncProblem => ({ state, files: [], detail: "", ...more })
const both = (p: SyncProblem) => [syncProblemText(p, "page"), syncProblemText(p, "computer")]

describe("what a sync problem says, on the page in Desde and on the computer that has it", () => {
  it("a conflict in one file", () => {
    expect(both(problem("conflict", { files: ["src/pages/overview.tsx"] }))).toEqual([
      {
        heading: "Sync conflict",
        text: "The same part of `src/pages/overview.tsx` was changed on two of your computers. This page shows the change that arrived first. The computer with the other change has stopped syncing.",
        files: [],
        fix: "To fix it, run `/desde:sync` in Claude Code on that computer, and choose what to keep.",
      },
      {
        heading: "Sync conflict",
        text: "The same part of `src/pages/overview.tsx` was changed on two of your computers. Desde shows the change that arrived first. This computer has the other change, and has stopped syncing.",
        files: [],
        fix: "To fix it, run `/desde:sync` in Claude Code here, and choose what to keep.",
      },
    ])
  })

  it("a conflict in several files, with their names apart", () => {
    const files = ["a.tsx", "b.tsx", "c.tsx"]
    const [page, computer] = both(problem("conflict", { files }))
    expect(page).toEqual({
      heading: "Sync conflict",
      text: "The same parts of 3 files were changed on two of your computers. This page shows the changes that arrived first. The computer with the other changes has stopped syncing.",
      files,
      fix: "To fix it, run `/desde:sync` in Claude Code on that computer, and choose what to keep.",
    })
    expect(computer?.text).toContain("Desde shows the changes that arrived first. This computer has the other changes, and has stopped syncing.")
  })

  it("a choice that is waiting", () => {
    expect(both(problem("needs-choice", { files: ["a.txt"] }))).toEqual([
      {
        heading: "Choose what to keep",
        text: "One of your computers has other files than Desde for this branch. Nothing was changed.",
        files: [],
        fix: "Run `/desde:sync` in Claude Code on that computer to choose.",
      },
      {
        heading: "Choose what to keep",
        text: "This computer has other files than Desde for this branch. Nothing was changed.",
        files: [],
        fix: "Run `/desde:sync` in Claude Code here to choose.",
      },
    ])
  })

  it("a git step that isn't finished", () => {
    expect(both(problem("paused", { detail: "merge" }))).toEqual([
      {
        heading: "Sync is paused",
        text: "A git step on your computer isn't finished, such as a merge or a rebase.",
        files: [],
        fix: "Finish it there. Your work syncs again after Claude's next turn.",
      },
      {
        heading: "Sync is paused",
        text: "A merge on this computer isn't finished.",
        files: [],
        fix: "Finish it here. Your work syncs again after Claude's next turn.",
      },
    ])
  })

  // Only the computer itself knows these two: there is no branch that Desde could show them on.
  it.each([
    ["no-branch", "No branch is checked out.", "Switch to a branch. Your work syncs again after Claude's next turn."],
    ["no-commits", "This repo has no commits yet.", "Make the first commit. Your work syncs after Claude's next turn."],
  ])("a checkout that can't sync: %s", (detail, text, fix) => {
    expect(syncProblemText(problem("paused", { detail }), "computer")).toMatchObject({ heading: "Sync is paused", text, fix })
  })

  it.each([
    "remote: fatal: pack exceeds maximum allowed size\nerror: remote unpack failed: unpack-objects abnormal exit",
    "error: RPC failed; HTTP 413 curl 22 The requested URL returned error: 413",
  ])("changes that are too large: %s", (detail) => {
    expect(both(problem("refused", { detail }))).toEqual([
      {
        heading: "Changes too large to sync",
        text: "Desde didn't accept the last changes from one of your computers, so this page doesn't show them. One sync can send up to 200 MB, and some servers allow less.",
        files: [],
        fix: "Remove large new files from the repo's folder on that computer. The rest syncs after Claude's next turn.",
      },
      {
        heading: "Changes too large to sync",
        text: "Desde didn't accept the last changes from this computer, so it doesn't show them. One sync can send up to 200 MB, and some servers allow less.",
        files: [],
        fix: "Remove large new files from the repo's folder. The rest syncs after Claude's next turn.",
      },
    ])
  })

  it("changes that were refused for another reason, which only the computer shows", () => {
    expect(both(problem("refused", { detail: "Only editors and admins can sync" }))).toEqual([
      {
        heading: "Changes not accepted",
        text: "Desde didn't accept the last changes from one of your computers, so this page doesn't show them.",
        files: [],
        fix: "Run `/desde:sync` in Claude Code on that computer. It tries again, and says why if it fails.",
      },
      {
        heading: "Changes not accepted",
        text: "Desde didn't accept the last changes from this computer, so it doesn't show them. The reason: Only editors and admins can sync.",
        files: [],
        fix: "Once that is solved, your work syncs after Claude's next turn.",
      },
    ])
  })

  it("a sync that didn't finish", () => {
    expect(both(problem("busy"))).toEqual([
      {
        heading: "Sync didn't finish",
        text: "Files kept changing while one of your computers was syncing. This page may not show your latest work.",
        files: [],
        fix: "It tries again after Claude's next turn. To try now, run `/desde:sync` in Claude Code on that computer.",
      },
      {
        heading: "Sync didn't finish",
        text: "Files kept changing while this computer was syncing. Desde may not show your latest work.",
        files: [],
        fix: "It tries again after Claude's next turn. To try now, run `/desde:sync` in Claude Code here.",
      },
    ])
  })

  it("a sync that failed, and one this page doesn't know yet", () => {
    const failed = {
      heading: "Sync failed",
      text: "Something went wrong while one of your computers was syncing. This page may not show your latest work.",
      files: [],
      fix: "Run `/desde:sync` in Claude Code on that computer. It tries again, and says why if it fails.",
    }
    expect(syncProblemText(problem("crashed"), "page")).toEqual(failed)
    expect(syncProblemText(problem("something new"), "page")).toEqual(failed)
    expect(syncProblemText(problem("crashed", { detail: "disk full" }), "computer")).toEqual({
      heading: "Sync failed",
      text: "Something went wrong while this computer was syncing. Desde may not show your latest work. The reason: disk full.",
      files: [],
      fix: "Run `/desde:sync` in Claude Code here to try again.",
    })
  })
})
