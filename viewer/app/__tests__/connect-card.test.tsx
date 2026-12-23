// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fail, ok, routeTable, useFetchOverride, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import { ConnectCard } from "../connect/connect-card"

const OPTIONS = "GET /api/v1/connect/options"
const APPROVE = "POST /api/v1/connect/approve"
const ONE = { id: "p1", name: "Checkout", slug: "checkout" }
const TWO = { id: "p2", name: "Gateway", slug: "gateway" }

const go = vi.fn()

function Page({ routes, port = 45001 }: { routes: Record<string, FetchOverrideResult>; port?: number }) {
  useFetchOverride(routeTable(routes))
  return (
    <ConnectCard remote="https://github.com/acme/widget" challenge="c" state="s&1" port={port} device="laptop" go={go} />
  )
}
const connect = () => screen.getByRole<HTMLButtonElement>("button", { name: "Connect" })

afterEach(() => {
  cleanup()
  go.mockReset()
})

describe("approving a connection", () => {
  it("sends the code to the program that asked, on this computer", async () => {
    render(<Page routes={{ [OPTIONS]: ok({ canSync: true, projects: [ONE] }), [APPROVE]: ok({ code: "a+b" }) }} />)
    expect(await screen.findByText("Project: Checkout")).toBeTruthy()
    fireEvent.click(connect())
    await waitFor(() => expect(go).toHaveBeenCalledWith("http://127.0.0.1:45001/connected?code=a%2Bb&state=s%261"))
  })

  it("asks which project when several use the repo", async () => {
    render(<Page routes={{ [OPTIONS]: ok({ canSync: true, projects: [ONE, TWO] }) }} />)
    expect((await screen.findByRole("radio", { name: "Checkout" })).getAttribute("aria-checked")).toBe("true")
    expect(screen.getByRole("radio", { name: "Gateway" })).toBeTruthy()
  })

  it.each([
    ["signed out", fail(401, "Sign in required"), /Sign in to Desde in another tab/],
    ["the Viewer role", ok({ canSync: false, projects: [ONE] }), /Only editors and admins can connect a repo/],
    ["no project", ok({ canSync: true, projects: [] }), /No project here uses this repo/],
    ["a broken server", fail(500, ""), /server had a problem/],
  ])("says what to do: %s", async (_name, answer, text) => {
    render(<Page routes={{ [OPTIONS]: answer }} />)
    expect((await screen.findByRole("status")).textContent).toMatch(text)
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull()
  })

  it("refuses a link without a usable port, and asks the server nothing", () => {
    render(<Page port={80} routes={{ [OPTIONS]: ok({ canSync: true, projects: [ONE] }) }} />)
    expect(screen.getByRole("status").textContent).toMatch(/This link is incomplete/)
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull()
  })

  it("can be tried again after a refusal", async () => {
    render(<Page routes={{ [OPTIONS]: ok({ canSync: true, projects: [ONE] }), [APPROVE]: fail(403, "Only editors and admins can connect a repo") }} />)
    await screen.findByText("Project: Checkout")
    fireEvent.click(connect())
    expect((await screen.findByRole("status")).textContent).toBe("Only editors and admins can connect a repo")
    expect(connect().disabled).toBe(false)
    expect(go).not.toHaveBeenCalled()
  })
})
