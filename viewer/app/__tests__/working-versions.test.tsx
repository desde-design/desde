// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { FirstBuild } from "../project/[slug]/first-build"
import { installFakeEventSource, openEventSources } from "../project/__tests__/fake-event-source"
import type { PushedLine } from "../../server/serve/branch-address"
import { VersionMenu } from "../project/version-menu"
import { describeChanges, versionNotice, type WorkingVersionList, type WorkingVersionSummary } from "../project/working-versions"

// A plain link loads the whole page. This marks the ones that go through Next's router.
vi.mock("next/link", () => ({
  default: ({ prefetch, ...rest }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-soft="true" data-prefetch={String(prefetch)} {...rest} />
  ),
}))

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

const HOUR = 3_600_000
const ago = (hours: number): string => new Date(Date.now() - hours * HOUR).toISOString()
const main: PushedLine = { branch: "main", state: "built", pushedAt: ago(2) }
const LIST: WorkingVersionList = { versions: [], unavailable: null, main, branches: [] }
const openMenu = () => fireEvent.keyDown(screen.getByRole("button", { name: "Choose a branch" }), { key: "Enter" })
/** Every line that opens something: its name, what it says, where it goes, and a star when it is open now. */
const lines = async () =>
  (await screen.findAllByRole("menuitem")).flatMap((item) => {
    const href = item.getAttribute("href")
    if (!href) return []
    const texts = Array.from(item.querySelectorAll("span > span")).map((part) => part.textContent)
    return [`${texts.join(" | ")} ${href}${item.getAttribute("aria-current") ? " *" : ""}`]
  })

describe("the branch menu", () => {
  it("is one list: the main branch, the reader's own work on it, and every other branch once", async () => {
    const own = { ...version, updatedAt: ago(1) }
    const onMain = { ...version, id: "cccccccccccccccc", branch: "main", uncommittedFiles: 1, updatedAt: ago(30) }
    const clean = { ...version, id: "bbbbbbbbbbbbbbbb", branch: "done", uncommittedFiles: 0, updatedAt: ago(0) }
    const branches = [
      { branch: "done", state: "built" as const, pushedAt: ago(48) },
      { branch: "feature-x", state: "built" as const, pushedAt: ago(3) },
      { branch: "feat/a b", state: "built" as const, pushedAt: ago(5) },
    ]
    render(<VersionMenu slug="demo" current="feature-x" list={{ ...LIST, versions: [clean, own, onMain], branches }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /project/demo",
      "main | Your work · 1 uncommitted file /project/demo/main",
      "feature-x | Your work · 3 uncommitted files /project/demo/feature-x *",
      "feat/a b | Pushed 5 hours ago /project/demo/feat/a%20b",
      "done | Pushed 2 days ago /project/demo/done",
    ])
    expect(screen.queryByText("Not pushed")).toBeNull()
    expect(screen.queryByText("Pushed")).toBeNull()
    expect(screen.queryByText("Mo", { exact: false })).toBeNull()
  })

  it.each([
    ["building", "Building now"],
    ["waiting", "Waiting for its turn to build"],
    ["failed", "The build failed"],
    ["none", "Not built yet"],
  ] as const)("says what the newest push is doing: %s", async (state, text) => {
    render(
      <VersionMenu
        slug="demo"
        current={null}
        list={{ ...LIST, main: { ...main, state }, branches: [{ branch: "new", state, pushedAt: null }] }}
      />,
    )
    openMenu()
    expect(await lines()).toEqual([`main | ${text} /project/demo *`, `new | ${text} /project/demo/new`])
  })

  it("keeps work without changes in it while its branch isn't on GitHub", async () => {
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [{ ...version, uncommittedFiles: 0 }] }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /project/demo *",
      "feature-x | Your work · No changes yet /project/demo/feature-x",
    ])
  })

  it("says when the sync of the reader's work has a problem", async () => {
    const stuck = { ...version, problem: { state: "conflict", files: ["a.tsx"], detail: "" } }
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [stuck] }} />)
    openMenu()
    expect((await lines())[1]).toBe("feature-x | Your work · Sync is paused /project/demo/feature-x")
  })

  it("marks the reader's own work on main when that is open", async () => {
    render(<VersionMenu slug="demo" current="main" list={{ ...LIST, versions: [{ ...version, branch: "main" }] }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /project/demo",
      "main | Your work · 3 uncommitted files /project/demo/main *",
    ])
  })

  it("names the branch on screen", () => {
    const name = () => screen.getByRole("button", { name: "Choose a branch" }).textContent
    const { rerender } = render(<VersionMenu slug="demo" list={LIST} current="feature-x" />)
    expect(name()).toBe("feature-x")
    rerender(<VersionMenu slug="demo" list={{ ...LIST, main: { ...main, branch: "trunk" } }} current={null} />)
    expect(name()).toBe("trunk")
    rerender(<VersionMenu slug="demo" list={{ ...LIST, main: { ...main, branch: null } }} current={null} />)
    expect(name()).toBe("Latest upload")
  })

  it("has one line for an uploaded project, and says why there can't be any other", async () => {
    const uploaded = { ...LIST, main: { ...main, branch: null }, unavailable: "Uploaded projects have no repo." }
    render(<VersionMenu slug="demo" list={uploaded} current={null} />)
    openMenu()
    expect(await lines()).toEqual(["Latest upload | Uploaded 2 hours ago /project/demo *"])
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
  })

  it("opens a branch without loading the whole page, so the reader keeps their screen", async () => {
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [version] }} />)
    openMenu()
    const links = (await screen.findAllByRole("menuitem")).filter((item) => item.hasAttribute("href"))
    expect(links.map((item) => item.getAttribute("data-soft"))).toEqual(["true", "true"])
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

it("leaves waiting for memory to the page that shows it, and still says what is wrong with the sync", () => {
  const time = () => "14:32"
  const problem = { state: "conflict", files: ["a.tsx"], detail: "" }
  // It asks again every few seconds, so its state goes back and forth.
  for (const state of ["stopped", "starting"]) {
    const waiting = { ...version, process: { state }, waitingForMemory: true, installFailed: { showing: "" } }
    expect(versionNotice(waiting, time)).toBeNull()
    expect(versionNotice({ ...waiting, problem }, time)).toBe("Sync is paused: the same place changed on both sides (a.tsx).")
  }
})
