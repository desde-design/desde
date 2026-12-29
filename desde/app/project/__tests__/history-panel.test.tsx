// @vitest-environment jsdom

/** The History tab: the reader's own changes on the branch whose page is open. */

import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { ReactNode } from "react"
import { fail, ok, routeTable, useFetchOverride } from "@/components/gallery/fetch-override"
import { HistoryPanel } from "../history-panel"

const entry = (id: string, more: object = {}) => ({
  ...{ id, commitSha: `commit of ${id}`, kind: "claude", createdAt: new Date().toISOString(), files: ["src/App.tsx"], said: null, isStopped: false },
  ...more,
})
const LINES = {
  moreFiles: 2,
  files: [
    {
      ...{ path: "src/App.tsx", change: "changed", hidden: null },
      places: [{ line: 12, lines: [{ kind: "same", text: "a" }, { kind: "removed", text: "  <b>" }, { kind: "added", text: "  <i>" }] }],
    },
    { path: "logo.png", change: "added", hidden: "binary", places: [] },
    { path: "long.txt", change: "deleted", hidden: "cut", places: [{ line: 0, lines: [{ kind: "removed", text: "one" }] }] },
  ],
}

let entries: ReturnType<typeof entry>[] | null
let isBroken: boolean
let asked: string[]
beforeEach(() => {
  entries = []
  isBroken = false
  asked = []
})
afterEach(cleanup)

function Page({ branch, mark = null }: { branch?: string; mark?: string | null }): ReactNode {
  const table = routeTable({
    "GET /api/v1/projects/p1/history": () =>
      entries ? ok({ versionId: entries.length > 0 ? "v1" : null, entries }) : fail(500, "It broke"),
    "GET /api/v1/working-versions/v1/history/c1": () => (isBroken ? fail(500, "It broke") : ok(LINES)),
  })
  useFetchOverride({
    match: table.match,
    respond: (url, init) => {
      asked.push(url)
      return table.respond(url.replace(/\?.*/, ""), init)
    },
  })
  return <HistoryPanel projectId="p1" branch={branch} mark={mark} />
}
const rows = () => screen.findAllByTestId("history-entry")

describe("the History tab", () => {
  it("says what it lists when there is nothing", async () => {
    render(<Page branch="feat/a b" />)
    expect(await screen.findByText("History lists your own changes on this branch.")).toBeTruthy()
    expect(asked).toEqual(["/api/v1/projects/p1/history?branch=feat%2Fa%20b"])
  })

  it("shows what Claude said, or else what kind of change it was and its files", async () => {
    entries = [
      entry("c1", { said: "The <b>button</b> is blue now." }),
      entry("c2"),
      entry("c3", { isStopped: true }),
      entry("c4", { kind: "hand", files: ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt"] }),
      entry("c5", { kind: "hand-or-claude" }),
      entry("c6", { kind: "combined" }),
    ]
    render(<Page />)
    expect((await rows()).map((row) => row.textContent)).toEqual([
      "The <b>button</b> is blue now.Claude turn · 1 file · just now",
      "Claude turn1 file · just nowsrc/App.tsx",
      "Claude turn, stopped1 file · just nowsrc/App.tsx",
      "Edited by hand5 files · just nowa.txtb.txtc.txtand 2 more",
      "Edited by hand or by Claude1 file · just nowsrc/App.tsx",
      "Combined1 file · just nowsrc/App.tsx",
    ])
  })

  it("shows the changed lines after a click, and closes them after another", async () => {
    entries = [entry("c1", { said: "Done." })]
    render(<Page />)
    const [row] = await rows()
    fireEvent.click(row!)
    expect(row!.getAttribute("aria-expanded")).toBe("true")
    const lines = within(await screen.findByRole("region", { name: "Changed lines in src/App.tsx" }))
    expect(lines.getByText("Line 12")).toBeTruthy()
    expect(lines.getByText("<b>").closest("[data-kind]")?.getAttribute("data-kind")).toBe("removed")
    expect(lines.getByText("<i>").closest("[data-kind]")?.textContent).toBe("+  <i>")
    for (const text of ["Not a text file", "The rest is too long to show", "2 more files not shown"]) expect(screen.getByText(text)).toBeTruthy()
    expect(screen.queryByText("Line 0")).toBeNull()
    fireEvent.click(row!)
    expect(screen.queryByTestId("history-lines")).toBeNull()
    fireEvent.click(row!)
    expect(asked.filter((url) => url.includes("working-versions"))).toHaveLength(1)
  })

  it("keeps an entry open while a new one arrives", async () => {
    entries = [entry("c1", { said: "First." })]
    const { rerender } = render(<Page mark="1" />)
    fireEvent.click((await rows())[0]!)
    await screen.findByText("Line 12")
    entries = [entry("c2", { said: "Second." }), ...entries]
    rerender(<Page mark="2" />)
    expect(await screen.findByText("Second.")).toBeTruthy()
    expect(screen.getByText("Line 12")).toBeTruthy()
    // One failed answer is no reason to take away what is on screen.
    entries = null
    rerender(<Page mark="3" />)
    await waitFor(() => expect(asked.filter((url) => url.endsWith("/p1/history"))).toHaveLength(3))
    expect(screen.getByText("Second.")).toBeTruthy()
  })

  it("reads the lines of an open entry again when its turn goes on", async () => {
    entries = [entry("c1")]
    const { rerender } = render(<Page mark="1" />)
    fireEvent.click((await rows())[0]!)
    await screen.findByText("Line 12")
    const times = () => asked.filter((url) => url.includes("working-versions")).length
    entries = [entry("c1", { commitSha: "a later one", said: "Now it is right." })]
    rerender(<Page mark="2" />)
    expect(await screen.findByText("Now it is right.")).toBeTruthy()
    // Still open, with the lines on screen while the new ones are on their way.
    expect(screen.getByText("Line 12")).toBeTruthy()
    await waitFor(() => expect(times()).toBe(2))
    // Nothing new for this one.
    entries = [entry("c2", { said: "Another." }), ...entries]
    rerender(<Page mark="3" />)
    await screen.findByText("Another.")
    expect(times()).toBe(2)
  })

  it("says when it couldn't load, and tries the lines again at the next click", async () => {
    entries = null
    const { unmount } = render(<Page />)
    expect(await screen.findByText("Couldn't load the history")).toBeTruthy()
    unmount()
    entries = [entry("c1")]
    isBroken = true
    render(<Page />)
    const [row] = await rows()
    fireEvent.click(row!)
    expect(await screen.findByRole("alert")).toBeTruthy()
    isBroken = false
    fireEvent.click(row!)
    fireEvent.click(row!)
    expect(await screen.findByText("Line 12")).toBeTruthy()
  })
})
