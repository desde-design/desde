// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { NeverDeployed } from "../project/[slug]/never-deployed"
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

afterEach(cleanup)

const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Choose a version" }), { key: "Enter" })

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

describe("Connect Claude Code in the menu", () => {
  function Menu({ versions, unavailable = null }: { versions: WorkingVersionSummary[]; unavailable?: string | null }) {
    useFetchOverride(routeTable({ "GET /api/v1/connect/account": ok({ name: "Sam", canSync: true }) }))
    return <VersionMenu slug="demo" list={{ versions, unavailable }} current={null} />
  }
  const second = { ...version, id: "bbbbbbbbbbbbbbbb", branch: "new-menu" }

  it.each([
    ["no versions", []],
    ["two versions", [version, second]],
  ])("is the last item with %s, and opens the steps after the menu closes", async (_name, versions) => {
    render(<Menu versions={versions} />)
    openMenu()
    const items = await screen.findAllByRole("menuitem")
    expect(items).toHaveLength(versions.length + 2)
    expect(items.at(-1)?.textContent).toBe("Connect Claude Code")

    fireEvent.click(items.at(-1)!)
    const dialog = await screen.findByRole("dialog", { name: "Connect Claude Code" })
    expect(await within(dialog).findByText("/desde:connect http://localhost:3000")).toBeTruthy()
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull())
    expect(screen.getByRole("dialog", { name: "Connect Claude Code" })).toBeTruthy()
  })

  it("says what will show here, without the command", async () => {
    render(<Menu versions={[]} />)
    openMenu()
    expect(
      await screen.findByText("Work that is not on GitHub yet shows here when someone uses Claude Code in this repo."),
    ).toBeTruthy()
  })

  it.each([
    ["no versions", []],
    ["a version from before", [version]],
  ])("is replaced by the reason when the project can't show unfinished work: %s", async (_name, versions) => {
    render(<Menu versions={versions} unavailable="Uploaded projects have no repo." />)
    openMenu()
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
    expect(screen.queryByRole("menuitem", { name: "Connect Claude Code" })).toBeNull()
  })
})

describe("the page of a project that was never deployed", () => {
  function Page({ role }: { role: string | null }) {
    const user = role && { id: "u1", provider: "email", email: "sam@example.com", displayName: "Sam", avatarUrl: "", role, createdAt: "" }
    useFetchOverride(routeTable({ "GET /api/v1/me": ok({ user, authEnabled: true, signInUrl: "/signin", emailSignInEnabled: true }) }))
    return <NeverDeployed project={{ id: "p1", slug: "demo", name: "Demo", activeDeploymentId: null, access: "public-link" }} />
  }

  it.each(["admin", "editor", "viewer"])("has the menu before anyone has a version, for the %s role", async (role) => {
    render(<Page role={role} />)
    expect(await screen.findByRole("button", { name: "Choose a version" })).toBeTruthy()
    openMenu()
    expect(await screen.findByRole("menuitem", { name: "Connect Claude Code" })).toBeTruthy()
  })

  it("has no menu for someone who is signed out, because they can't see unfinished work", async () => {
    render(<Page role={null} />)
    expect(await screen.findByText("Never deployed")).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Choose a version" })).toBeNull()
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
