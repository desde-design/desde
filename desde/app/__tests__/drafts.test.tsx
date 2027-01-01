// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { ComponentProps } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { FirstBuild } from "../projects/[slug]/first-build"
import { installFakeEventSource, openEventSources } from "../projects/__tests__/fake-event-source"
import type { PushedLine } from "../../server/branches/pushed"
import { VersionMenu } from "../projects/version-menu"
import { DraftNotice } from "../projects/draft-notice"
import { describeChanges, draftNotice, draftSummary, type DraftList, type DraftSummary } from "../projects/drafts"

// A plain link loads the whole page. This marks the ones that go through Next's router.
vi.mock("next/link", () => ({
  default: ({ prefetch, ...rest }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a data-soft="true" data-prefetch={String(prefetch)} {...rest} />
  ),
}))

const version: DraftSummary = {
  id: "abcdefghijklmnop",
  branch: "feature-x",
  owner: { id: "u1", name: "Mo" },
  uncommittedFiles: 3,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-21T14:32:00Z",
  problems: [],
  process: { state: "running" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}

afterEach(cleanup)

const HOUR = 3_600_000
const ago = (hours: number): string => new Date(Date.now() - hours * HOUR).toISOString()
const main: PushedLine = { branch: "main", state: "built", pushedAt: ago(2) }
const LIST: DraftList = { versions: [], unavailable: null, main, branches: [] }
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
      "main | Pushed 2 hours ago /projects/demo",
      "main | Your work · 1 uncommitted file /projects/demo/main",
      "feature-x | Your work · 3 uncommitted files /projects/demo/feature-x *",
      "feat/a b | Pushed 5 hours ago /projects/demo/feat/a%20b",
      "done | Pushed 2 days ago /projects/demo/done",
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
    expect(await lines()).toEqual([`main | ${text} /projects/demo *`, `new | ${text} /projects/demo/new`])
  })

  it("keeps work without changes in it while its branch isn't on GitHub", async () => {
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [{ ...version, uncommittedFiles: 0 }] }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /projects/demo *",
      "feature-x | Your work · No changes yet /projects/demo/feature-x",
    ])
  })

  it("says when the sync of the reader's work has a problem", async () => {
    const stuck = { ...version, problems: [{ id: "p1", state: "conflict", files: ["a.tsx"], detail: "" }] }
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [stuck] }} />)
    openMenu()
    expect((await lines())[1]).toBe("feature-x | Your work · Sync is paused /projects/demo/feature-x")
  })

  it.each([
    ["conflict", "Sync is paused"],
    ["needs-choice", "Sync is paused"],
    ["paused", "Sync is paused"],
    ["refused", "The last sync was refused"],
    ["busy", "The last sync didn't finish"],
    ["crashed", "The last sync failed"],
    ["something new", "The last sync failed"],
  ])("has a short text for each problem: %s", (state, text) => {
    expect(draftSummary({ ...version, problems: [{ id: "p1", state, files: [], detail: "" }] })).toBe(text)
  })

  it("marks the reader's own work on main when that is open", async () => {
    render(<VersionMenu slug="demo" current="main" list={{ ...LIST, versions: [{ ...version, branch: "main" }] }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /projects/demo",
      "main | Your work · 3 uncommitted files /projects/demo/main *",
    ])
  })

  it("has the branches that aren't built after the ones that are", async () => {
    const branches = [
      { branch: "a-old", state: "none" as const, pushedAt: null },
      { branch: "b-old", state: "none" as const, pushedAt: null },
      { branch: "new", state: "built" as const, pushedAt: ago(48) },
    ]
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, branches }} />)
    openMenu()
    expect(await lines()).toEqual([
      "main | Pushed 2 hours ago /projects/demo *",
      "new | Pushed 2 days ago /projects/demo/new",
      "a-old | Not built yet /projects/demo/a-old",
      "b-old | Not built yet /projects/demo/b-old",
    ])
  })

  describe("the search field", () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ branch: `feat/Card-${i}`, state: "none" as const, pushedAt: null }))
    const field = () => screen.queryByRole("textbox", { name: "Find a branch" })
    const show = (n: number) => {
      render(<VersionMenu slug="demo" current={null} list={{ ...LIST, branches: many(n) }} />)
      openMenu()
    }

    it("is there from eleven branches on", async () => {
      show(9)
      expect(await lines()).toHaveLength(10)
      expect(field()).toBeNull()
      cleanup()
      show(10)
      expect(await lines()).toHaveLength(11)
      expect(field()).toBeTruthy()
    })

    it("finds branches by any part of their name, and says when there is none", async () => {
      show(300)
      fireEvent.change(field()!, { target: { value: "card-29" } })
      expect(await lines()).toHaveLength(11)
      fireEvent.change(field()!, { target: { value: "nope" } })
      expect(screen.getByText("No branch has this in its name.")).toBeTruthy()
      expect(screen.queryAllByRole("menuitem")).toEqual([])
    })

    it("gets what is typed anywhere in the menu, and the arrow goes back to the list", async () => {
      show(300)
      const [first] = await screen.findAllByRole("menuitem")
      first!.focus()
      fireEvent.keyDown(first!, { key: "f" })
      expect(document.activeElement).toBe(field())
      fireEvent.keyDown(field()!, { key: "ArrowDown" })
      expect(document.activeElement).toBe(first)
    })

    it("starts empty each time the menu opens", async () => {
      show(300)
      fireEvent.change(field()!, { target: { value: "card-29" } })
      fireEvent.keyDown(field()!, { key: "Escape" })
      openMenu()
      expect(await lines()).toHaveLength(301)
    })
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
    expect(await lines()).toEqual(["Latest upload | Uploaded 2 hours ago /projects/demo *"])
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
  })

  it("opens a branch without loading the whole page, so the reader keeps their screen", async () => {
    render(<VersionMenu slug="demo" current={null} list={{ ...LIST, versions: [version] }} />)
    openMenu()
    const links = (await screen.findAllByRole("menuitem")).filter((item) => item.hasAttribute("href"))
    expect(links.map((item) => item.getAttribute("data-soft"))).toEqual(["true", "true"])
  })
})

describe("the end of the menu", () => {
  it("is the last branch: connecting Claude Code is in Settings", async () => {
    render(<VersionMenu slug="demo" list={{ ...LIST, versions: [version] }} current={null} />)
    openMenu()
    const items = await screen.findAllByRole("menuitem")
    expect(items.map((item) => item.getAttribute("href"))).toEqual(["/projects/demo", "/projects/demo/feature-x"])
    expect(screen.queryByRole("separator")).toBeNull()
  })

  it.each([
    ["no versions", []],
    ["a version from before", [version]],
  ])("is the reason when the project can't show unfinished work: %s", async (_name, versions) => {
    render(<VersionMenu slug="demo" list={{ ...LIST, versions, unavailable: "Uploaded projects have no repo." }} current={null} />)
    openMenu()
    expect(await screen.findByText("Uploaded projects have no repo.")).toBeTruthy()
    expect(screen.getByRole("separator")).toBeTruthy()
  })
})

describe("the page of a project without a build", () => {
  function Page({ role }: { role: string | null }) {
    const user = role && { id: "u1", provider: "email", email: "sam@example.com", displayName: "Sam", avatarUrl: "", role, createdAt: "" }
    useFetchOverride(routeTable({ "GET /api/v1/auth/me": ok({ user, authEnabled: true, signInUrl: "/signin", emailSignInEnabled: true }) }))
    return <FirstBuild project={{ id: "p1", slug: "demo", name: "Demo", activeBuildId: null, access: "public-link" }} state="building" />
  }
  const sendList = () =>
    act(() => {
      for (const source of openEventSources("/live/branches")) source.dispatch("drafts", LIST)
    })
  beforeEach(() => installFakeEventSource())
  afterEach(() => vi.unstubAllGlobals())

  it.each(["admin", "editor", "viewer"])("has the menu before anyone has unpushed work, for the %s role", async (role) => {
    render(<Page role={role} />)
    sendList()
    expect(await screen.findByRole("button", { name: "Choose a branch" })).toBeTruthy()
    // The list needs a connection only while the menu is open.
    expect(openEventSources("/live/branches")).toHaveLength(0)
    openMenu()
    expect(await screen.findByRole("menuitem", { name: /^main/ })).toBeTruthy()
  })

  it.each(["admin", "editor", "viewer"])("has the settings menu, which leads to the steps to connect Claude Code, for the %s role", async (role) => {
    render(<Page role={role} />)
    fireEvent.keyDown(await screen.findByTestId("account-menu"), { key: "Enter" })
    const item = await screen.findByRole("menuitem", { name: "Claude Code" })
    expect(item.getAttribute("href")).toBe("/settings?section=claude-code")
  })

  it("has the menu for someone who is signed out too", async () => {
    render(<Page role={null} />)
    sendList()
    expect(await screen.findByRole("link", { name: /sign in/i })).toBeTruthy()
    expect(screen.getByRole("button", { name: "Choose a branch" })).toBeTruthy()
  })
})

it("counts in plain words", () => {
  expect(describeChanges({ uncommittedFiles: 1, unpushedCommits: 2, commitsToPull: 1 })).toBe(
    "1 uncommitted file, 2 unpushed commits, 1 commit to pull",
  )
})

it("says one thing at a time, the most useful first", () => {
  const time = () => "14:32"
  expect(draftNotice(version, time)).toBeNull()
  expect(draftNotice({ ...version, process: { state: "stopped" } }, time)).toBe("Paused. Reload to start.")
  expect(draftNotice({ ...version, problems: [{ id: "p1", state: "crashed", files: [], detail: "" }] }, time)).toMatchObject({ heading: "Sync failed" })
  expect(draftNotice({ ...version, installFailed: { showing: "" }, process: { state: "stopped" } }, time)).toBe(
    "Couldn't install the latest packages. Showing the version from 14:32.",
  )
  expect(draftNotice({ ...version, problems: [{ id: "p1", state: "conflict", files: ["a.tsx"], detail: "" }] }, time)).toMatchObject({ heading: "Sync conflict" })
})

it("says why it is paused, when the server knows", () => {
  const paused = (pausedFor: DraftSummary["pausedFor"]) =>
    draftNotice({ ...version, process: { state: "stopped" }, pausedFor }, () => "14:32")
  expect(paused("memory")).toBe("Paused, because another prototype needed the memory. Reload to start it again.")
  expect(paused({ unusedMs: 30 * 60_000 })).toBe("Paused, because nobody used it for 30 minutes. Reload to start it again.")
  expect(paused({ unusedMs: 60_000 })).toBe("Paused, because nobody used it for 1 minute. Reload to start it again.")
  expect(paused(null)).toBe("Paused. Reload to start.")
})

it("leaves waiting for memory to the page that shows it, and still says what is wrong with the sync", () => {
  const time = () => "14:32"
  const problems = [{ id: "p1", state: "conflict", files: ["a.tsx"], detail: "" }]
  // It asks again every few seconds, so its state goes back and forth.
  for (const state of ["stopped", "starting"]) {
    const waiting = { ...version, process: { state }, waitingForMemory: true, installFailed: { showing: "" } }
    expect(draftNotice(waiting, time)).toBeNull()
    expect(draftNotice({ ...waiting, problems }, time)).toMatchObject({ heading: "Sync conflict" })
  }
})

it("leaves starting to the page that says it, and still says what else is wrong", () => {
  const time = () => "14:32"
  const starting = { ...version, process: { state: "starting" } }
  expect(draftNotice(starting, time)).toBe("Starting")
  expect(draftNotice(starting, time, { frameSaysStarting: true })).toBeNull()
  const problems = [{ id: "p1", state: "conflict", files: ["a.tsx"], detail: "" }]
  expect(draftNotice({ ...starting, problems }, time, { frameSaysStarting: true })).toMatchObject({ heading: "Sync conflict" })
  expect(draftNotice({ ...starting, installFailed: { showing: "" } }, time, { frameSaysStarting: true })).toContain("Couldn't install")
  // The page that says it is what starts a paused one, so that one is about to start.
  const paused = { ...version, process: { state: "stopped" }, pausedFor: "memory" } as const
  expect(draftNotice(paused, time, { frameSaysStarting: true })).toBeNull()
  expect(draftNotice(paused, time)).toContain("Paused")
})

describe("the note about a sync problem", () => {
  const show = (files: string[], state = "conflict") => {
    render(<DraftNotice version={{ ...version, problems: [{ id: "p1", state, files, detail: "" }] }} />)
    return screen.getByTestId("draft-notice")
  }

  it("has a heading, what happened, and a command to copy", () => {
    const note = show(["src/a.tsx"])
    expect(Array.from(note.querySelectorAll("p")).map((part) => part.textContent)).toEqual([
      "Sync conflict",
      "The same part of src/a.tsx was changed in two of your Claude Code sessions. This page shows the change that arrived first. The session with the other change has stopped syncing.",
      "To fix it, run /desde:sync in that session, and choose what to keep.",
    ])
    expect(Array.from(note.querySelectorAll("code")).map((part) => part.textContent)).toEqual(["src/a.tsx", "/desde:sync"])
    expect(screen.getByRole("button", { name: "Copy /desde:sync" })).toBeTruthy()
    expect(screen.queryByRole("list")).toBeNull()
  })

  describe("its close button", () => {
    const conflict = { id: "p1", state: "conflict", files: ["src/a.tsx"], detail: "" }
    const refused = { id: "p2", state: "refused", files: [], detail: "" }
    const open = (...problems: DraftSummary["problems"]) => render(<DraftNotice version={{ ...version, problems }} />)
    const heading = () => screen.queryByTestId("draft-notice")?.querySelector("p")?.textContent ?? null
    const close = () => fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    beforeEach(() => window.localStorage.clear())

    it("hides that problem, also after a reload", () => {
      open(conflict)
      close()
      expect(heading()).toBeNull()
      cleanup()
      open(conflict)
      expect(heading()).toBeNull()
    })

    it("shows a new problem, also when it says the same", () => {
      const { rerender } = open(conflict)
      close()
      rerender(<DraftNotice version={{ ...version, problems: [{ ...conflict, id: "p3" }] }} />)
      expect(heading()).toBe("Sync conflict")
    })

    it("leaves the note about another computer's problem, whichever came last", () => {
      const { rerender } = open(refused, conflict)
      close()
      expect(heading()).toBe("Sync conflict")
      rerender(<DraftNotice version={{ ...version, problems: [conflict, refused] }} />)
      expect(heading()).toBe("Sync conflict")
      close()
      expect(heading()).toBeNull()
      cleanup()
      open(refused, conflict)
      expect(heading()).toBeNull()
    })

    it("works for this visit when the browser blocks storage", () => {
      vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("blocked") })
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("blocked") })
      open(conflict)
      close()
      expect(heading()).toBeNull()
      vi.restoreAllMocks()
    })

    it("is only on notes about the sync", () => {
      render(<DraftNotice version={{ ...version, process: { state: "stopped" }, problems: [conflict] }} />)
      expect(heading()).toBeNull()
      expect(screen.getByTestId("draft-notice").textContent).toBe("Paused. Reload to start.")
      expect(screen.queryByRole("button", { name: "Dismiss" })).toBeNull()
    })
  })

  it("lists the names of several files, up to five", () => {
    show(["1", "2", "3", "4", "5", "6", "7"])
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["1", "2", "3", "4", "5", "and 2 more"])
  })

  it("lists all of them when that takes no more room", () => {
    show(["1", "2", "3", "4", "5", "6"])
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["1", "2", "3", "4", "5", "6"])
  })
})
