// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { FirstBuild } from "../project/[slug]/first-build"
import { installFakeEventSource, openEventSources } from "../project/__tests__/fake-event-source"
import { VersionMenu } from "../project/version-menu"
import { describeChanges, versionNotice, type WorkingVersionList, type WorkingVersionSummary } from "../project/working-versions"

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

const LIST: WorkingVersionList = { versions: [], unavailable: null, main: "main", branches: [] }
const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Choose a branch" }), { key: "Enter" })
const links = async () =>
  (await screen.findAllByRole("menuitem")).flatMap((item) => {
    const href = item.getAttribute("href")
    return href ? [`${item.textContent} ${href}${item.getAttribute("aria-current") ? " *" : ""}`] : []
  })

describe("the branch menu", () => {
  it("has the main branch, the reader's unpushed work, and every other pushed branch once", async () => {
    const pushed = { ...version, id: "bbbbbbbbbbbbbbbb", branch: "done", uncommittedFiles: 0 }
    render(
      <VersionMenu slug="demo" current="feature-x" list={{ ...LIST, versions: [version, pushed], branches: ["done", "feat/a b", "feature-x"] }} />,
    )
    openMenu()
    expect(await links()).toEqual([
      "main /project/demo",
      "feature-x3 uncommitted files /project/demo/feature-x *",
      "done /project/demo/done",
      "feat/a b /project/demo/feat/a%20b",
    ])
  })

  it("keeps work without changes in it while its branch isn't on GitHub", async () => {
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [{ ...version, uncommittedFiles: 0 }] }} />)
    openMenu()
    expect(await links()).toEqual(["main /project/demo *", "feature-xNo changes yet /project/demo/feature-x"])
  })

  it("has the reader's own work on main beside what was pushed", async () => {
    render(<VersionMenu slug="demo" current="main" list={{ ...LIST, versions: [{ ...version, branch: "main" }] }} />)
    openMenu()
    expect(await links()).toEqual(["main /project/demo", "main3 uncommitted files /project/demo/main *"])
  })

  it("names the branch on screen", () => {
    const name = () => screen.getByRole("button", { name: "Choose a branch" }).textContent
    const { rerender } = render(<VersionMenu slug="demo" list={LIST} current="feature-x" />)
    expect(name()).toBe("feature-x")
    rerender(<VersionMenu slug="demo" list={{ ...LIST, main: "trunk" }} current={null} />)
    expect(name()).toBe("trunk")
    rerender(<VersionMenu slug="demo" list={{ ...LIST, main: null }} current={null} />)
    expect(name()).toBe("Latest upload")
  })

  it("says why there can't be any unpushed work", async () => {
    render(<VersionMenu slug="demo" list={{ ...LIST, main: null, unavailable: "Uploaded projects have no repo." }} current={null} />)
    openMenu()
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
  })
})

describe("Connect Claude Code in the menu", () => {
  function Menu({ versions, unavailable = null }: { versions: WorkingVersionSummary[]; unavailable?: string | null }) {
    useFetchOverride(routeTable({ "GET /api/v1/connect/account": ok({ name: "Sam", canSync: true }) }))
    return <VersionMenu slug="demo" list={{ ...LIST, versions, unavailable }} current={null} />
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
      await screen.findByText("Your work that is not on GitHub yet shows here when you use Claude Code in this repo."),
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

describe("the page of a project without a build", () => {
  function Page({ role }: { role: string | null }) {
    const user = role && { id: "u1", provider: "email", email: "sam@example.com", displayName: "Sam", avatarUrl: "", role, createdAt: "" }
    useFetchOverride(routeTable({ "GET /api/v1/me": ok({ user, authEnabled: true, signInUrl: "/signin", emailSignInEnabled: true }) }))
    return <FirstBuild project={{ id: "p1", slug: "demo", name: "Demo", activeDeploymentId: null, access: "public-link" }} state="building" />
  }
  const sendList = () =>
    act(() => {
      for (const source of openEventSources("/working-versions/stream")) source.dispatch("versions", LIST)
    })
  beforeEach(() => installFakeEventSource())
  afterEach(() => vi.unstubAllGlobals())

  it.each(["admin", "editor", "viewer"])("has the menu before anyone has unpushed work, for the %s role", async (role) => {
    render(<Page role={role} />)
    sendList()
    expect(await screen.findByRole("button", { name: "Choose a branch" })).toBeTruthy()
    // The list needs a connection only while the menu is open.
    expect(openEventSources("/working-versions/stream")).toHaveLength(0)
    openMenu()
    expect(await screen.findByRole("menuitem", { name: "Connect Claude Code" })).toBeTruthy()
  })

  it("has no menu for someone who is signed out, because they see no branches", async () => {
    render(<Page role={null} />)
    sendList()
    expect(await screen.findByRole("link", { name: /sign in/i })).toBeTruthy()
    expect(screen.queryByRole("button", { name: "Choose a branch" })).toBeNull()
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
