// @vitest-environment jsdom

/** An open page goes where its reader's computer changes something, and a note says so (decision 41). */

import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { LocalState } from "../../../server/drafts/service"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { FirstBuild } from "../[slug]/first-build"
import ProjectLayout from "../[slug]/layout"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import type { DraftList, DraftSummary } from "../drafts"
import { installFakeEventSource, LINK_STREAM, openEventSources } from "./fake-event-source"

const router = { refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }
vi.mock("next/navigation", () => ({ useRouter: () => router }))

const ID = "p1"
const BUILD: ReviewShellProject = {
  id: ID,
  slug: "demo",
  shown: "build",
  name: "Demo",
  access: "all-members",
  publicLinksEnabled: true,
  serveDomain: "apps.desde.localhost",
  capability: "a-key",
  capabilityRequired: true,
  shellOrigin: "http://desde.localhost:3100",
  prototypeOrigin: "http://demo.apps.desde.localhost:3100",
  mode: "subdomain",
  serve: "static",
  range: null,
  buildId: "d1",
}
const VERSION: DraftSummary = {
  id: "abcdefghijklmnop",
  branch: "feature-x",
  owner: { id: "u1", name: "Mo" },
  uncommittedFiles: 1,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-23T14:32:00Z",
  problems: [],
  process: { state: "running" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}

const COMMENT = {
  id: "c1",
  projectId: ID,
  body: "Is this right?",
  author: { displayName: "Ana" },
  position: { anchorSelector: "h1", page: "/", anchorX: 0, anchorY: 0 },
  mentions: [],
  replies: [],
  resolved: false,
  branch: "feature-x",
  createdAt: "2026-12-23T10:00:00Z",
  updatedAt: "2026-12-23T10:00:00Z",
}

function Page({ children }: { children: ReactNode }): ReactNode {
  const base = `/api/v1/projects/${ID}`
  const user = { id: "u1", role: "viewer", email: "a@example.com", displayName: "A", avatarUrl: "", provider: "email", createdAt: "" }
  useFetchOverride(
    routeTable({
      "GET /api/v1/auth/me": ok({ user, authEnabled: true, signInUrl: null }),
      [`GET ${base}/comments`]: ok({ comments: [COMMENT] }),
      [`GET ${base}/participants`]: ok({ participants: [] }),
      [`GET ${base}/builds`]: ok({ builds: [] }),
      [`GET ${base}`]: ok({ id: ID, name: "Demo" }),
    }),
  )
  return <ProjectLayout>{children}</ProjectLayout>
}
/** The page behind a link: a branch's, or without one the project's. Another branch is another build. */
const link = (branch?: string, project: Partial<ReviewShellProject> = {}): ReactNode => (
  <Page>
    <ReviewShell key={branch ?? "main"} project={{ ...BUILD, branch, ...project }} />
  </Page>
)
const hear = (event: string, data: unknown): void =>
  act(() => {
    for (const source of openEventSources(LINK_STREAM)) source.dispatch(event, data)
  })
const local = (page: string, isCheckedOut: boolean, on = page): LocalState => ({ page, isCheckedOut, on, changed: null, since: "start" })
/** The same, right after the local computer changed something on `branch`, or went there. */
const changed = (page: string, branch: string, at: number): LocalState => ({ page, isCheckedOut: page === branch, on: branch, changed: { branch, at }, since: "start" })
const main = { branch: "main", state: "built" as const, pushedAt: "2026-12-23T14:32:00Z" }
const LIST: DraftList = { versions: [], unavailable: null, main, branches: [] }
const sendBranches = (): void =>
  act(() => {
    for (const source of openEventSources("/live/branches")) source.dispatch("drafts", LIST)
  })
const says = (): string | undefined => screen.queryByTestId("local-notice")?.textContent ?? undefined
const goesTo = (name: string) => screen.getByRole("link", { name }).getAttribute("href")

beforeEach(() => {
  installFakeEventSource()
  router.replace.mockClear()
  router.refresh.mockClear()
  window.sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const WENT = (to: string, from: string): string => `Your computer is working on branch ${to}, so this page opened it. Back to ${from}`
const IS_ON = (branch: string): string => `Your computer is on branch ${branch}. Open ${branch}`

describe("a page goes where the local computer changes something", () => {
  it("opens that branch once, and says where it came from", () => {
    const { rerender } = render(link("feature-x"))
    hear("local", local("feature-x", true))
    expect(says()).toBeUndefined()
    hear("local", changed("feature-x", "feat/a b", 1))
    hear("local", changed("feature-x", "feat/a b", 1))
    expect(router.replace.mock.calls).toEqual([["/projects/demo/feat/a%20b"]])
    // Not the note: this page is on its way.
    expect(says()).toBeUndefined()

    rerender(link("feat/a b"))
    expect(says()).toBe(WENT("feat/a b", "feature-x"))
    expect(goesTo("Back to feature-x")).toBe("/projects/demo/feature-x")
    hear("local", changed("feat/a b", "feat/a b", 2))
    expect(says()).toBe(WENT("feat/a b", "feature-x"))
    expect(router.replace).toHaveBeenCalledTimes(1)
  })

  it("also from a branch the reader picked, which the local computer was never on", () => {
    const { rerender } = render(link("feature-x"))
    hear("local", changed("feature-x", "feature-x", 1))
    rerender(link())
    hear("local", changed("main", "feature-x", 1))
    expect(router.replace).not.toHaveBeenCalled()
    hear("local", changed("main", "feature-x", 2))
    expect(router.replace).toHaveBeenCalledWith("/projects/demo/feature-x")
    rerender(link("feature-x"))
    expect(says()).toBe(WENT("feature-x", "main"))
    expect(goesTo("Back to main")).toBe("/projects/demo")
  })

  it("stays after the reader went back, until the next change", () => {
    const { rerender } = render(link("feature-x"))
    hear("local", local("feature-x", true))
    hear("local", changed("feature-x", "feature-y", 1))
    rerender(link("feature-y"))
    hear("local", changed("feature-y", "feature-y", 1))
    rerender(link("feature-x"))
    // A turn that changes nothing.
    hear("local", changed("feature-x", "feature-y", 1))
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(says()).toBeUndefined()
    hear("local", changed("feature-x", "feature-y", 2))
    expect(router.replace).toHaveBeenCalledTimes(2)
  })

  it("doesn't go to a change from before the page was opened", () => {
    render(link("feature-x"))
    hear("local", changed("feature-x", "feature-y", 5))
    expect(router.replace).not.toHaveBeenCalled()
    expect(says()).toBe(IS_ON("feature-y"))
  })

  it("catches a change that came while another page was opening", () => {
    const { rerender } = render(link("feature-x"))
    hear("local", changed("feature-x", "feature-x", 1))
    rerender(link())
    hear("local", changed("main", "feature-x", 2))
    expect(router.replace).toHaveBeenCalledWith("/projects/demo/feature-x")
  })

  it("works while the reader's unpushed work is on screen", () => {
    render(link("feature-x", { version: VERSION, shown: "draft", serve: "server" }))
    const send = (state: LocalState) =>
      act(() => {
        for (const source of openEventSources(`/drafts/${VERSION.id}/live`)) {
          source.dispatch("origin", {
            mode: "subdomain",
            origin: BUILD.prototypeOrigin,
            serve: "server",
            process: { state: "running", port: 1, since: "2026-12-23T14:32:00Z", generation: 1 },
            buildId: VERSION.id,
            shown: "draft",
            version: VERSION,
            local: state,
          })
        }
      })
    send(local("feature-x", true))
    send(changed("feature-x", "feature-y", 1))
    expect(router.replace.mock.calls).toEqual([["/projects/demo/feature-y"]])
  })

  it("works while the branch waits for its first build, and says it there too", async () => {
    const page = (branch: string) => (
      <Page>
        <FirstBuild key={branch} project={{ ...BUILD, activeBuildId: null, access: "all-members" }} state="building" branch={branch} />
      </Page>
    )
    const { rerender } = render(page("feature-x"))
    hear("local", local("feature-x", true))
    hear("local", changed("feature-x", "feature-y", 1))
    expect(router.replace).toHaveBeenCalledWith("/projects/demo/feature-y")
    rerender(page("feature-y"))
    // It points at the branch menu, which waits for the list and for who is reading.
    await screen.findByTestId("account-menu")
    sendBranches()
    expect(says()).toBe(WENT("feature-y", "feature-x"))
  })

  it("goes along when the page itself was made anew in between", () => {
    const { rerender } = render(link("feature-x"))
    hear("local", local("feature-x", true))
    rerender(
      <Page>
        <ReviewShell key="newer build" project={{ ...BUILD, branch: "feature-x", buildId: "d2" }} />
      </Page>,
    )
    hear("local", changed("feature-x", "feature-y", 1))
    expect(router.replace).toHaveBeenCalledWith("/projects/demo/feature-y")
  })
})

describe("while a comment is open", () => {
  const WORKS_ON = "Your computer is working on branch feature-y. Open feature-y"
  const openComment = async (): Promise<void> => {
    fireEvent.click(await screen.findByText("Is this right?"))
    expect(outside()).not.toBeNull()
  }
  /** What covers the page while a comment is open. A click on it closes the comment. */
  const outside = () => document.querySelector(".fixed.inset-0.z-40")
  const closeComment = (): void => void fireEvent.click(outside()!)

  it("the page stays, also when the comment is closed, and the note has the link", async () => {
    const { rerender } = render(link("feature-x"))
    hear("local", local("feature-x", true))
    await openComment()
    hear("local", changed("feature-x", "feature-y", 1))
    expect(says()).toBe(WORKS_ON)
    closeComment()
    hear("local", changed("feature-x", "feature-y", 1))
    expect(router.replace).not.toHaveBeenCalled()
    expect(says()).toBe(WORKS_ON)
    expect(goesTo("Open feature-y")).toBe("/projects/demo/feature-y")
    // A new build of the same branch makes the page anew.
    rerender(
      <Page>
        <ReviewShell key="newer build" project={{ ...BUILD, branch: "feature-x", buildId: "d2" }} />
      </Page>,
    )
    hear("local", changed("feature-x", "feature-y", 1))
    expect(says()).toBe(WORKS_ON)
    rerender(link("feature-y"))
    expect(says()).toBeUndefined()
  })

  it("the page goes along with the next change after that", async () => {
    render(link("feature-x"))
    hear("local", local("feature-x", true))
    await openComment()
    hear("local", changed("feature-x", "feature-y", 1))
    closeComment()
    hear("local", changed("feature-x", "feature-y", 2))
    expect(router.replace.mock.calls).toEqual([["/projects/demo/feature-y"]])
  })

  it("the note goes away when the local computer works on this branch again", async () => {
    render(link("feature-x"))
    hear("local", local("feature-x", true))
    await openComment()
    hear("local", changed("feature-x", "feature-y", 1))
    hear("local", changed("feature-x", "feature-x", 2))
    expect(says()).toBeUndefined()
  })

  it("the note stays closed, and no other one takes its place", async () => {
    const { rerender } = render(link())
    hear("local", local("main", false, "feature-x"))
    rerender(link("feature-x"))
    hear("local", local("feature-x", true))
    await openComment()
    hear("local", changed("feature-x", "feature-y", 1))
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    closeComment()
    expect(says()).toBeUndefined()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it("new content of the same branch waits too", async () => {
    render(link("feature-x"))
    hear("shown", "build")
    await openComment()
    hear("shown", "draft")
    expect(router.refresh).not.toHaveBeenCalled()
    closeComment()
    expect(router.refresh).toHaveBeenCalledTimes(1)
  })
})

describe("the note about the local computer's branch", () => {
  it("shows on a page that was loaded on another branch, and that page stays", () => {
    render(link("feature-x"))
    hear("local", local("feature-x", false, "feature-y"))
    expect(says()).toBe(IS_ON("feature-y"))
    expect(goesTo("Open feature-y")).toBe("/projects/demo/feature-y")
    expect(router.replace).not.toHaveBeenCalled()
  })

  it("isn't there for a branch that is checked out, or for somebody who never synced this project", () => {
    render(link("feature-x"))
    expect(says()).toBeUndefined()
    hear("local", local("feature-x", true, "feature-y"))
    expect(says()).toBeUndefined()
    hear("local", null)
    expect(says()).toBeUndefined()
  })

  it("doesn't come after the reader picked the branch, until a reload or a restart of the server", () => {
    const note = local("main", false, "feature-x")
    const { rerender, unmount } = render(link("feature-x"))
    hear("local", local("feature-x", true))
    rerender(link())
    sendBranches()
    hear("local", note)
    expect(says()).toBeUndefined()
    // A new build of the same page is no reason either.
    rerender(
      <Page>
        <ReviewShell key="newer build" project={{ ...BUILD, buildId: "d2" }} />
      </Page>,
    )
    sendBranches()
    hear("local", note)
    expect(says()).toBeUndefined()
    hear("local", { ...note, since: "restart" })
    expect(says()).toBe(IS_ON("feature-x"))
    unmount()
    render(link())
    sendBranches()
    hear("local", note)
    expect(says()).toBe(IS_ON("feature-x"))
  })

  it("stays closed on this branch, also after a reload", () => {
    const note = local("feature-x", false, "feature-y")
    const { unmount } = render(link("feature-x"))
    hear("local", note)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(says()).toBeUndefined()
    unmount()
    const again = render(link("feature-x"))
    hear("local", note)
    expect(says()).toBeUndefined()
    again.unmount()

    const other = render(link("feature-z"))
    hear("local", local("feature-z", false, "feature-y"))
    expect(says()).toBe(IS_ON("feature-y"))
    other.unmount()
    render(link("feature-x"))
    hear("local", note)
    expect(says()).toBe(IS_ON("feature-y"))
  })

  it("closes in one project only", () => {
    const note = local("main", false, "feature-y")
    const first = render(link())
    sendBranches()
    hear("local", note)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(says()).toBeUndefined()
    first.unmount()

    const other = render(link(undefined, { id: "p2", slug: "other" }))
    sendBranches()
    hear("local", note)
    expect(says()).toContain("Open feature-y")
    other.unmount()

    // And the other project's note doesn't bring this one back.
    render(link())
    sendBranches()
    hear("local", note)
    expect(says()).toBeUndefined()
  })
})

describe("the popup that points at the branch menu", () => {
  const away = local("feature-x", false, "feature-y")
  const dismiss = () => screen.getByRole("button", { name: "Dismiss" })

  it("comes by itself, and leaves the focus and the Escape key alone", () => {
    render(link("feature-x"))
    sendBranches()
    const focused = screen.getByRole("button", { name: "Collapse panel" })
    focused.focus()
    hear("local", away)
    expect(says()).toBe("Your computer is on branch feature-y. Open feature-y")
    expect(document.activeElement).toBe(focused)
    // `fireEvent` answers false when somebody stopped the key.
    expect(fireEvent.keyDown(focused, { key: "Escape" })).toBe(true)
    fireEvent.pointerDown(document.body)
    expect(says()).toBeDefined()
  })

  it("comes right after the branch menu for the keyboard, and gives the focus back to it when it closes", () => {
    render(link("feature-x"))
    sendBranches()
    hear("local", away)
    const menu = screen.getByRole("button", { name: "Choose a branch" })
    const stops = Array.from(document.querySelectorAll("a[href], button"))
    expect(stops.slice(stops.indexOf(menu) + 1, stops.indexOf(menu) + 3)).toEqual([
      screen.getByRole("link", { name: "Open feature-y" }),
      dismiss(),
    ])
    dismiss().focus()
    fireEvent.click(dismiss())
    expect(says()).toBeUndefined()
    expect(document.activeElement).toBe(menu)
  })

  it("points at the button that opens the panel while the panel is collapsed", () => {
    render(link("feature-x"))
    sendBranches()
    fireEvent.click(screen.getByRole("button", { name: "Collapse panel" }))
    hear("local", away)
    expect(says()).toBe("Your computer is on branch feature-y. Open feature-y")
    dismiss().focus()
    fireEvent.click(dismiss())
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open panel" }))
    fireEvent.click(screen.getByRole("button", { name: "Open panel" }))
    expect(says()).toBeUndefined()
  })

  it("goes away when the branches match again", () => {
    render(link("feature-x"))
    hear("local", away)
    expect(says()).toBeDefined()
    hear("local", local("feature-x", true))
    expect(says()).toBeUndefined()
  })

  it("is announced by a line that was there before it, also on the next page", () => {
    const { rerender } = render(link("feature-x"))
    const announced = screen.getByTestId("local-announcement")
    expect(announced.getAttribute("aria-live")).toBe("polite")
    expect(announced.textContent).toBe("")
    hear("local", local("feature-x", true))
    hear("local", changed("feature-x", "feature-y", 1))
    rerender(link("feature-y"))
    expect(screen.getByTestId("local-announcement")).toBe(announced)
    expect(announced.textContent).toBe("Your computer is working on branch feature-y, so this page opened it.")
    fireEvent.click(dismiss())
    expect(announced.textContent).toBe("")
  })
})

it("the settings menu beside the branch menu leads to the steps to connect Claude Code", async () => {
  render(link("feature-x"))
  sendBranches()
  expect(screen.getByRole("button", { name: "Choose a branch" })).toBeTruthy()
  fireEvent.keyDown(await screen.findByTestId("account-menu"), { key: "Enter" })
  const item = await screen.findByRole("menuitem", { name: "Claude Code" })
  expect(item.getAttribute("href")).toBe("/settings?section=claude-code")
})
