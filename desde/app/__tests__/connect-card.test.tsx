// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fail, ok, routeTable, useFetchOverride, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import { ConnectCard } from "../connect/connect-card"

const ACCOUNT = "GET /api/v1/plugin/connect/account"
const APPROVE = "POST /api/v1/plugin/connect/approve"
const SAM = ok({ name: "Sam", canSync: true })

const go = vi.fn()

function Page({ routes, port = 45001 }: { routes: Record<string, FetchOverrideResult>; port?: number }) {
  useFetchOverride(routeTable(routes))
  return <ConnectCard challenge="c" state="s&1" port={port} device="MacBookPro" go={go} />
}
const signIn = () => screen.getByRole<HTMLButtonElement>("button", { name: "Sign in" })

afterEach(() => {
  cleanup()
  go.mockReset()
})

describe("signing a computer in", () => {
  it("names the local computer and the person, and sends the code to the program that asked", async () => {
    render(<Page routes={{ [ACCOUNT]: SAM, [APPROVE]: ok({ code: "a+b" }) }} />)
    expect(screen.getByText("Sign in to Desde on MacBookPro")).toBeTruthy()
    expect(await screen.findByText("Account: Sam")).toBeTruthy()
    fireEvent.click(signIn())
    await waitFor(() => expect(go).toHaveBeenCalledWith("http://127.0.0.1:45001/connected?code=a%2Bb&state=s%261"))
  })

  it.each([
    ["signed out", fail(401, "Sign in required"), /Sign in to Desde in another tab/],
    ["the Viewer role", ok({ name: "Sam", canSync: false }), /Only editors and admins can sync from Claude Code/],
    ["a broken server", fail(500, ""), /server had a problem/],
  ])("says what to do: %s", async (_name, answer, text) => {
    render(<Page routes={{ [ACCOUNT]: answer }} />)
    expect((await screen.findByRole("status")).textContent).toMatch(text)
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull()
  })

  it("refuses a link without a usable port, and asks the server nothing", () => {
    render(<Page port={80} routes={{ [ACCOUNT]: SAM }} />)
    expect(screen.getByRole("status").textContent).toMatch(/This link is incomplete/)
    expect(screen.queryByRole("button", { name: "Sign in" })).toBeNull()
  })

  it("can be tried again after a refusal", async () => {
    render(<Page routes={{ [ACCOUNT]: SAM, [APPROVE]: fail(403, "Only editors and admins can sync from Claude Code") }} />)
    await screen.findByText("Account: Sam")
    fireEvent.click(signIn())
    expect((await screen.findByRole("status")).textContent).toBe("Only editors and admins can sync from Claude Code")
    expect(signIn().disabled).toBe(false)
    expect(go).not.toHaveBeenCalled()
  })
})
