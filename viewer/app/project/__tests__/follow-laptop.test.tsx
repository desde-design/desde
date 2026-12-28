// @vitest-environment jsdom

/** An open page goes along when its reader moves to another branch on their laptop (X44), and says so when it doesn't show their branch (X45). */

import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { LaptopState } from "../../../server/working-versions/service"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { FirstBuild } from "../[slug]/first-build"
import ProjectLayout from "../[slug]/layout"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import type { WorkingVersionList, WorkingVersionSummary } from "../working-versions"
import { installFakeEventSource, openEventSources } from "./fake-event-source"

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
  deploymentId: "d1",
}
const VERSION: WorkingVersionSummary = {
  id: "abcdefghijklmnop",
  branch: "feature-x",
  owner: { id: "u1", name: "Mo" },
  uncommittedFiles: 1,
  unpushedCommits: 0,
  commitsToPull: 0,
  updatedAt: "2026-12-23T14:32:00Z",
  problem: null,
  process: { state: "running" },
  waitingForMemory: false,
  pausedFor: null,
  installFailed: null,
}

function Page({ children }: { children: ReactNode }): ReactNode {
  const base = `/api/v1/projects/${ID}`
  const user = { id: "u1", role: "viewer", email: "a@example.com", displayName: "A", avatarUrl: "", provider: "email", createdAt: "" }
  useFetchOverride(
    routeTable({
      "GET /api/v1/me": ok({ user, authEnabled: true, signInUrl: null }),
      [`GET ${base}/comments`]: ok({ comments: [] }),
      [`GET ${base}/participants`]: ok({ participants: [] }),
      [`GET ${base}/deployments`]: ok({ deployments: [] }),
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
    for (const source of openEventSources("/prototype-origin/stream")) source.dispatch(event, data)
  })
const laptop = (page: string, isCheckedOut: boolean, on = page): LaptopState => ({ page, isCheckedOut, on })
const main = { branch: "main", state: "built" as const, pushedAt: "2026-12-23T14:32:00Z" }
const LIST: WorkingVersionList = { versions: [], unavailable: null, main, branches: [] }
const sendBranches = (): void =>
  act(() => {
    for (const source of openEventSources("/working-versions/stream")) source.dispatch("versions", LIST)
  })
const says = (): string | undefined => screen.queryByTestId("laptop-notice")?.textContent ?? undefined
const goesTo = (name: string) => screen.getByRole("link", { name }).getAttribute("href")

beforeEach(() => {
  installFakeEventSource()
  router.replace.mockClear()
  window.sessionStorage.clear()
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("a page that shows the branch the laptop left", () => {
  it("opens the new branch once, and says where it came from", () => {
    const { rerender } = render(link("feature-x"))
    hear("laptop", laptop("feature-x", true))
    expect(says()).toBeUndefined()
    hear("laptop", laptop("feature-x", false, "feat/a b"))
    hear("laptop", laptop("feature-x", false, "feat/a b"))
    expect(router.replace.mock.calls).toEqual([["/project/demo/feat/a%20b"]])
    // Not the note: this page is on its way.
    expect(says()).toBeUndefined()

    rerender(link("feat/a b"))
    expect(says()).toBe("Your laptop switched to branch feat/a b, so this page did too. Back to feature-x")
    expect(goesTo("Back to feature-x")).toBe("/project/demo/feature-x")
    hear("laptop", laptop("feat/a b", true))
    expect(says()).toBe("Your laptop switched to branch feat/a b, so this page did too. Back to feature-x")
  })

  it("stays after the reader went back", () => {
    const { rerender } = render(link("feature-x"))
    hear("laptop", laptop("feature-x", true))
    hear("laptop", laptop("feature-x", false, "feature-y"))
    rerender(link("feature-y"))
    hear("laptop", laptop("feature-y", true))
    rerender(link("feature-x"))
    hear("laptop", laptop("feature-x", false, "feature-y"))
    expect(router.replace).toHaveBeenCalledTimes(1)
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
    // And the line about following doesn't come back when the reader opens feature-y again.
    rerender(link("feature-y"))
    hear("laptop", laptop("feature-y", true))
    expect(says()).toBeUndefined()
  })

  it("works from the project's own link, which shows the main branch", () => {
    const { rerender } = render(link())
    hear("laptop", laptop("main", true))
    expect(says()).toBeUndefined()
    hear("laptop", laptop("main", false, "feature-y"))
    expect(router.replace).toHaveBeenCalledWith("/project/demo/feature-y")
    rerender(link("feature-y"))
    expect(says()).toBe("Your laptop switched to branch feature-y, so this page did too. Back to main")
    expect(goesTo("Back to main")).toBe("/project/demo")
  })

  it("works while the reader's unpushed work is on screen", () => {
    render(link("feature-x", { version: VERSION, shown: "version", serve: "server" }))
    const send = (state: LaptopState) =>
      act(() => {
        for (const source of openEventSources(`/working-versions/${VERSION.id}/stream`)) {
          source.dispatch("origin", {
            mode: "subdomain",
            origin: BUILD.prototypeOrigin,
            serve: "server",
            process: { state: "running", port: 1, since: "2026-12-23T14:32:00Z", generation: 1 },
            deploymentId: VERSION.id,
            shown: "version",
            version: VERSION,
            laptop: state,
          })
        }
      })
    send(laptop("feature-x", true))
    send(laptop("feature-x", false, "feature-y"))
    expect(router.replace.mock.calls).toEqual([["/project/demo/feature-y"]])
  })

  it("works while the branch waits for its first build, and says it there too", async () => {
    const page = (branch: string) => (
      <Page>
        <FirstBuild key={branch} project={{ ...BUILD, activeDeploymentId: null, access: "all-members" }} state="building" branch={branch} />
      </Page>
    )
    const { rerender } = render(page("feature-x"))
    hear("laptop", laptop("feature-x", true))
    hear("laptop", laptop("feature-x", false, "feature-y"))
    expect(router.replace).toHaveBeenCalledWith("/project/demo/feature-y")
    rerender(page("feature-y"))
    // It points at the branch menu, which waits for the list and for who is reading.
    await screen.findByTestId("account-menu")
    sendBranches()
    expect(says()).toBe("Your laptop switched to branch feature-y, so this page did too. Back to feature-x")
  })

  it("goes along when the page itself was made anew in between", () => {
    const { rerender } = render(link("feature-x"))
    hear("laptop", laptop("feature-x", true))
    rerender(
      <Page>
        <ReviewShell key="newer build" project={{ ...BUILD, branch: "feature-x", deploymentId: "d2" }} />
      </Page>,
    )
    hear("laptop", laptop("feature-x", false, "feature-y"))
    expect(router.replace).toHaveBeenCalledWith("/project/demo/feature-y")
  })
})

describe("the note about the laptop's branch", () => {
  it("shows on a page of a branch that isn't checked out, and that page stays", () => {
    render(link("feature-x"))
    hear("laptop", laptop("feature-x", false, "feature-y"))
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
    expect(goesTo("Open feature-y")).toBe("/project/demo/feature-y")
    // The reader goes on to a third branch. This page never showed what they left.
    hear("laptop", laptop("feature-x", false, "feature-z"))
    expect(says()).toBe("Your laptop is on branch feature-z. Open feature-z")
    expect(router.replace).not.toHaveBeenCalled()
  })

  it("isn't there for a branch that is checked out, or for somebody who never synced this project", () => {
    render(link("feature-x"))
    expect(says()).toBeUndefined()
    hear("laptop", laptop("feature-x", true, "feature-y"))
    expect(says()).toBeUndefined()
    hear("laptop", null)
    expect(says()).toBeUndefined()
  })

  it("stays closed until the reader opens another branch, also after a reload", () => {
    const note = laptop("feature-x", false, "feature-y")
    const { unmount } = render(link("feature-x"))
    hear("laptop", note)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(says()).toBeUndefined()
    unmount()
    const again = render(link("feature-x"))
    hear("laptop", note)
    expect(says()).toBeUndefined()

    again.rerender(link("feature-z"))
    hear("laptop", laptop("feature-z", false, "feature-y"))
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
    again.rerender(link("feature-x"))
    hear("laptop", note)
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
  })

  it("closes in one project only", () => {
    const note = laptop("main", false, "feature-y")
    const first = render(link())
    sendBranches()
    hear("laptop", note)
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }))
    expect(says()).toBeUndefined()
    first.unmount()

    const other = render(link(undefined, { id: "p2", slug: "other" }))
    sendBranches()
    hear("laptop", note)
    expect(says()).toContain("Open feature-y")
    other.unmount()

    // And the other project's note doesn't bring this one back.
    render(link())
    sendBranches()
    hear("laptop", note)
    expect(says()).toBeUndefined()
  })
})

describe("the popup that points at the branch menu", () => {
  const away = laptop("feature-x", false, "feature-y")
  const dismiss = () => screen.getByRole("button", { name: "Dismiss" })

  it("comes by itself, and leaves the focus and the Escape key alone", () => {
    render(link("feature-x"))
    sendBranches()
    const focused = screen.getByRole("button", { name: "Collapse panel" })
    focused.focus()
    hear("laptop", away)
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
    expect(document.activeElement).toBe(focused)
    // `fireEvent` answers false when somebody stopped the key.
    expect(fireEvent.keyDown(focused, { key: "Escape" })).toBe(true)
    fireEvent.pointerDown(document.body)
    expect(says()).toBeDefined()
  })

  it("comes right after the branch menu for the keyboard, and gives the focus back to it when it closes", () => {
    render(link("feature-x"))
    sendBranches()
    hear("laptop", away)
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
    hear("laptop", away)
    expect(says()).toBe("Your laptop is on branch feature-y. Open feature-y")
    dismiss().focus()
    fireEvent.click(dismiss())
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Open panel" }))
    fireEvent.click(screen.getByRole("button", { name: "Open panel" }))
    expect(says()).toBeUndefined()
  })

  it("goes away when the branches match again", () => {
    render(link("feature-x"))
    hear("laptop", away)
    expect(says()).toBeDefined()
    hear("laptop", laptop("feature-x", true))
    expect(says()).toBeUndefined()
  })

  it("is announced by a line that was there before it, also on the next page", () => {
    const { rerender } = render(link("feature-x"))
    const announced = screen.getByTestId("laptop-announcement")
    expect(announced.getAttribute("aria-live")).toBe("polite")
    expect(announced.textContent).toBe("")
    hear("laptop", laptop("feature-x", true))
    hear("laptop", away)
    rerender(link("feature-y"))
    expect(screen.getByTestId("laptop-announcement")).toBe(announced)
    expect(announced.textContent).toBe("Your laptop switched to branch feature-y, so this page did too.")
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
