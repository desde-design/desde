// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { versionHref, versionIdFromLink } from "../project/version-link"
import { VersionMenu } from "../project/version-menu"
import { describeChanges, versionNotice, type WorkingVersionSummary } from "../project/working-versions"

const version: WorkingVersionSummary = {
  id: "abcdefghijklmnop",
  branch: "feature-x",
  owner: { id: "u1", name: "Mo" },
  uncommittedFiles: 3,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-21T14:32:00Z",
  problem: null,
  process: { state: "running" },
  waitingForMemory: false,
  installFailed: null,
}

describe("the version menu", () => {
  it("lists each version as a link that can be shared", async () => {
    render(<VersionMenu slug="demo" list={{ versions: [version], unavailable: null }} current={null} />)
    fireEvent.keyDown(screen.getByRole("button", { name: "Choose a version" }), { key: "Enter" })
    const link = await screen.findByRole("menuitem", { name: /Mo · feature-x\s*3 uncommitted files/ })
    expect(link.getAttribute("href")).toBe("/project/demo/mo-feature-x-abcdefghijklmnop")
  })

  it("says why there can't be any", async () => {
    render(<VersionMenu slug="demo" list={{ versions: [], unavailable: "Uploaded projects have no repo." }} current={null} />)
    fireEvent.keyDown(screen.getByRole("button", { name: "Choose a version" }), { key: "Enter" })
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
  })

  it("names the version on screen", () => {
    render(<VersionMenu slug="demo" list={{ versions: [], unavailable: null }} current={version} />)
    expect(screen.getByRole("button", { name: "Choose a version" }).textContent).toBe("Mo · feature-x")
  })
})

describe("a version's link", () => {
  const link = (name: string, branch: string) => versionHref("demo", { id: version.id, branch, owner: { name } })

  it("can be read, whatever the names hold", () => {
    expect(link("Zoë Q. Lee", "feat/New_Card")).toBe("/project/demo/zoe-q-lee-feat-new-card-abcdefghijklmnop")
    expect(link("莫", "功能")).toBe("/project/demo/abcdefghijklmnop")
    expect(link("Mo", "x".repeat(200)).length).toBeLessThan(100)
  })

  it("opens by the id at the end, so an old name still works", () => {
    for (const text of ["mo-feature-x-abcdefghijklmnop", "old-name-abcdefghijklmnop", "abcdefghijklmnop"]) {
      expect(versionIdFromLink(text)).toBe("abcdefghijklmnop")
    }
    for (const text of ["", "mo-feature-x", "mo-ABCDEFGHIJKLMNOP", "xabcdefghijklmnop"]) expect(versionIdFromLink(text)).toBeNull()
  })
})

it("counts in plain words", () => {
  expect(describeChanges({ uncommittedFiles: 1, unpushedCommits: 2, commitsToPull: 1 })).toBe(
    "1 uncommitted file, 2 unpushed commits, 1 commit to pull",
  )
})

it("says one thing at a time, the most useful first", () => {
  const time = () => "14:32"
  expect(versionNotice(version, time)).toBeNull()
  expect(versionNotice({ ...version, process: { state: "stopped" } }, time)).toBe("Paused. Reload to start.")
  expect(versionNotice({ ...version, process: { state: "stopped" }, waitingForMemory: true }, time)).toBe(
    "Waiting for memory. It starts on its own.",
  )
  expect(versionNotice({ ...version, problem: { state: "crashed", files: [], detail: "" } }, time)).toBe(
    "The last sync failed on the owner's computer.",
  )
  expect(versionNotice({ ...version, installFailed: { showing: "" }, process: { state: "stopped" } }, time)).toBe(
    "Couldn't install the latest packages. Showing the version from 14:32.",
  )
  expect(versionNotice({ ...version, problem: { state: "conflict", files: ["a.tsx"], detail: "" } }, time)).toBe(
    "Sync is paused: the same place changed on both sides (a.tsx).",
  )
})
