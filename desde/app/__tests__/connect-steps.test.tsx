// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { fail, ok, routeTable, useFetchOverride, type FetchOverrideResult } from "@/components/gallery/fetch-override"
import { ConnectSteps } from "../connect/connect-steps"
import { SettingsNav } from "../settings/settings-nav"

const ACCOUNT = "GET /api/v1/plugin/connect/account"
const SAM = ok({ name: "Sam", canSync: true })
const VIEWER_ROLE = ok({ name: "Sam", canSync: false })
const ROLE_SENTENCE = "Only editors and admins can sync from Claude Code. Ask an admin to change your role."

const COMMANDS = [
  "/plugin marketplace add desde-design/desde",
  "/plugin install desde@desde",
  // The address the reader has open, with its port.
  "/desde:connect http://localhost:3000",
]

type Routes = Record<string, FetchOverrideResult | (() => FetchOverrideResult)>

function Steps({ routes }: { routes: Routes }) {
  useFetchOverride(routeTable(routes))
  return <ConnectSteps />
}

function Settings({ routes }: { routes: Routes }) {
  useFetchOverride(routeTable(routes))
  return <SettingsNav />
}

const copyButtons = () => screen.queryAllByRole("button", { name: /^Copy / })

const writeText = vi.fn<(text: string) => Promise<void>>()
beforeEach(() => {
  writeText.mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
})
afterEach(() => {
  cleanup()
  writeText.mockReset()
  Reflect.deleteProperty(navigator, "clipboard")
})

describe("the steps to connect Claude Code", () => {
  it("gives an editor three commands in order, and each copies exactly its own text", async () => {
    render(<Steps routes={{ [ACCOUNT]: SAM }} />)
    await screen.findByText(COMMANDS[2])
    expect(copyButtons()).toHaveLength(3)
    for (const button of copyButtons()) fireEvent.click(button)
    await waitFor(() => expect(writeText.mock.calls.map(([text]) => text)).toEqual(COMMANDS))
    expect(await screen.findAllByText("Copied")).toHaveLength(3)
  })

  it("tells the Viewer role who can sync, and shows no command", async () => {
    render(<Steps routes={{ [ACCOUNT]: VIEWER_ROLE }} />)
    expect(await screen.findByText(ROLE_SENTENCE)).toBeTruthy()
    expect(copyButtons()).toHaveLength(0)
    expect(screen.queryByText(/Your work shows here/)).toBeNull()
  })

  it.each([
    ["a broken server", fail(500, ""), "The server had a problem. Try again in a moment."],
    ["no connection", { networkError: true } as const, "Couldn't reach the server. Check your connection and try again."],
  ])("says that the account couldn't be loaded, and tries again: %s", async (_name, failure, text) => {
    let answer: FetchOverrideResult = failure
    render(<Steps routes={{ [ACCOUNT]: () => answer }} />)
    expect(await screen.findByText("Couldn't load your account")).toBeTruthy()
    expect(screen.getByText(text)).toBeTruthy()
    expect(screen.queryByText(ROLE_SENTENCE)).toBeNull()
    expect(copyButtons()).toHaveLength(0)

    answer = SAM
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(await screen.findByText(COMMANDS[2])).toBeTruthy()
    expect(screen.queryByText("Couldn't load your account")).toBeNull()
  })
})

describe("the Claude Code section in Settings", () => {
  it.each(["admin", "editor", "viewer"])("is there for the %s role", async (role) => {
    const user = {
      id: "u1",
      provider: "email",
      email: "sam@example.com",
      displayName: "Sam",
      avatarUrl: "",
      role,
      createdAt: "2026-12-23T09:00:00.000Z",
    }
    render(
      <Settings
        routes={{
          "GET /api/v1/auth/me": ok({ user, authEnabled: true, signInUrl: null, emailSignInEnabled: true }),
          [ACCOUNT]: role === "viewer" ? VIEWER_ROLE : SAM,
        }}
      />,
    )
    fireEvent.click(await screen.findByRole("button", { name: "Claude Code" }))
    expect(await screen.findByRole("heading", { name: "Claude Code" })).toBeTruthy()
    expect(await screen.findByText(role === "viewer" ? ROLE_SENTENCE : COMMANDS[2])).toBeTruthy()
  })
})
