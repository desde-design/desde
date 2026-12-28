// @vitest-environment jsdom

/** A comment clicked in the panel opens at its pin, on the screen it was made on. */

import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { ReviewShell, type ReviewShellProject } from "../[slug]/review-shell"
import { installFakeEventSource } from "./fake-event-source"
import { PROTOTYPE_ORIGIN } from "./fake-bridge-frame"

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }) }))

const ID = "p1"
const PROJECT: ReviewShellProject = {
  id: ID,
  slug: "demo",
  name: "Demo",
  access: "public-link",
  publicLinksEnabled: true,
  serveDomain: null,
  capability: null,
  shellOrigin: "http://localhost:3130",
  prototypeOrigin: PROTOTYPE_ORIGIN,
  mode: "loopback",
  serve: "static",
  range: null,
}
const comment = (id: string, body: string, page: string) => ({
  id,
  projectId: ID,
  body,
  author: { displayName: "Ana" },
  position: { anchorSelector: "h1", page, anchorX: 0, anchorY: 0 },
  mentions: [],
  replies: [],
  resolved: false,
  createdAt: "2026-12-23T10:00:00Z",
  updatedAt: "2026-12-23T10:00:00Z",
})
const HERE = comment("c1", "About the overview", "/")
const THERE = comment("c2", "About the workspaces", "/workspaces")

function Page({ children }: { children: ReactNode }): ReactNode {
  const base = `/api/v1/projects/${ID}`
  useFetchOverride(
    routeTable({
      [`GET ${base}/comments`]: ok({ comments: [HERE, THERE] }),
      [`GET ${base}/participants`]: ok({ participants: [] }),
      [`GET ${base}/deployments`]: ok({ deployments: [] }),
      [`GET ${base}`]: ok({ id: ID, name: "Demo" }),
    }),
  )
  return children
}

const rect = (left: number, top: number, size = 24) => ({ x: left, y: top, left, top, width: size, height: size, right: left + size, bottom: top + size })
const frame = (): Window => document.querySelector("iframe")!.contentWindow!
/** What the prototype tells the page. */
function hear(type: string, payload: unknown): void {
  const event = new MessageEvent("message", { data: { source: "desde-bridge", type, payload }, origin: PROTOTYPE_ORIGIN })
  Object.defineProperty(event, "source", { value: frame() })
  act(() => void window.dispatchEvent(event))
}
const shows = (page: string): void => {
  hear("BRIDGE_READY", { version: "test", url: `${PROTOTYPE_ORIGIN}${page}` })
  hear("ROUTE_CHANGED", { url: `${PROTOTYPE_ORIGIN}${page}` })
}
const later = (ms: number): void => act(() => void vi.advanceTimersByTime(ms))

let posted: { type: string; payload?: unknown }[]
/** What the page asked of the prototype since the last call, about a comment. */
const asked = () => [...new Set(posted.splice(0).filter((m) => m.type === "NAVIGATE" || m.type === "HIGHLIGHT_COMMENT").map((m) => JSON.stringify(m.payload)))].map((m) => JSON.parse(m) as unknown)
/** Two answers with the same place: the prototype has stopped scrolling. */
const answer = (commentId: string, pinRect: unknown): void => {
  hear("COMMENT_PIN_CLICKED", { commentId, pinRect })
  hear("COMMENT_PIN_CLICKED", { commentId, pinRect })
}
const row = (id: string): HTMLElement => screen.getByTestId(`comment-row-${id}`)
/** Where the open comment is, or null. */
const card = (): { left: string; top: string } | null => {
  const box = document.querySelector<HTMLElement>(".fixed.inset-0.z-40 + .z-50")
  return box && { left: box.style.left, top: box.style.top }
}

async function open(project: ReviewShellProject): Promise<void> {
  installFakeEventSource()
  render(
    <Page>
      <ReviewShell project={project} />
    </Page>,
  )
  await screen.findByText(HERE.body)
  posted = []
  vi.spyOn(frame(), "postMessage").mockImplementation((message: unknown) => void posted.push(message as (typeof posted)[number]))
  vi.useFakeTimers()
}
afterEach(() => {
  vi.useRealTimers()
  cleanup()
})

describe("a click on a comment in the list", () => {
  beforeEach(() => open(PROJECT))

  it("opens it at its pin, and nowhere else before that", () => {
    shows("/")
    fireEvent.click(row("c1"))
    later(300)
    expect(asked()).toEqual([{ commentId: "c1" }])
    expect(card()).toBeNull()
    expect(row("c1").getAttribute("aria-pressed") ?? row("c1").getAttribute("aria-current")).toBe("true")
    answer("c1", rect(100, 50))
    expect(card()).toEqual({ left: "100px", top: "50px" })
    later(10_000)
    expect(card()).toEqual({ left: "100px", top: "50px" })
  })

  it("goes to its screen first", () => {
    shows("/")
    fireEvent.click(row("c2"))
    later(300)
    expect(asked()).toEqual([{ page: "/workspaces" }])
    shows("/workspaces")
    later(300)
    expect(asked()).toEqual([{ commentId: "c2" }])
    answer("c2", rect(200, 60))
    expect(card()).toEqual({ left: "200px", top: "60px" })
  })

  it("opens beside the list when its place in the prototype is gone, or no answer comes", () => {
    shows("/")
    fireEvent.click(row("c1"))
    later(300)
    answer("c1", rect(0, 0, 0))
    expect(card()?.left).toBe("8px")
    fireEvent.click(document.querySelector(".fixed.inset-0.z-40")!)
    expect(card()).toBeNull()
    fireEvent.click(row("c2"))
    later(3000)
    expect(card()).toBeNull()
    later(3000)
    expect(card()?.left).toBe("8px")
  })

  it("opens beside the list at once while there is no prototype on screen", () => {
    fireEvent.click(row("c1"))
    expect(card()?.left).toBe("8px")
    expect(asked()).toEqual([])
  })

  it("opens only the last one that was clicked", () => {
    shows("/")
    fireEvent.click(row("c1"))
    later(300)
    fireEvent.click(row("c2"))
    answer("c1", rect(100, 50))
    expect(card()).toBeNull()
    shows("/workspaces")
    later(300)
    answer("c2", rect(200, 60))
    expect(card()).toEqual({ left: "200px", top: "60px" })
  })

  it("waits until the prototype has stopped scrolling, and then stops asking", () => {
    shows("/")
    fireEvent.click(row("c1"))
    later(300)
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 700) })
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 200) })
    expect(card()).toBeNull()
    later(600)
    asked()
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 201) })
    expect(card()).toEqual({ left: "100px", top: "201px" })
    // Answers that were still on their way don't move or close it.
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 150) })
    expect(card()).toEqual({ left: "100px", top: "201px" })
    later(10_000)
    expect(asked()).toEqual([])
  })

  it("still opens at a click on its pin, after the prototype never answered", () => {
    shows("/")
    fireEvent.click(row("c1"))
    later(6000)
    fireEvent.click(document.querySelector(".fixed.inset-0.z-40")!)
    later(1000)
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 50) })
    expect(card()).toEqual({ left: "100px", top: "50px" })
  })

  it("opens a comment whose pin was clicked meanwhile", () => {
    shows("/")
    fireEvent.click(row("c2"))
    hear("COMMENT_PIN_CLICKED", { commentId: "c1", pinRect: rect(100, 50) })
    expect(card()).toEqual({ left: "100px", top: "50px" })
    shows("/workspaces")
    later(10_000)
    expect(asked()).toEqual([{ page: "/workspaces" }])
  })
})

it("goes to a comment's screen where all prototypes share one address", async () => {
  await open({ ...PROJECT, mode: "prototype-origin" })
  expect(document.querySelector("iframe")!.getAttribute("src")).toContain("/p/demo/")
  shows("/p/demo/")
  fireEvent.click(row("c2"))
  later(300)
  expect(asked()).toEqual([{ page: "/p/demo/workspaces" }])
  shows("/p/demo/workspaces")
  later(300)
  expect(asked()).toEqual([{ commentId: "c2" }])
})
