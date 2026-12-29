import type { Request } from "express"
import { expect, it, vi } from "vitest"
import { loadConfig } from "../config"
import type { AppDeps } from "../create-app"
import type { WorkingVersion } from "../shared/storage/types"
import { createVersionOrigin } from "./version-origin"

const version = { id: "abcdefghijklmnop", projectId: "p1" } as WorkingVersion
/** A local server whose prototypes open at `origin`. */
const answerWith = (origin: string) => {
  const deps = {
    config: loadConfig({ VIEWER_PUBLIC_URL: "http://localhost:3100", PORT: "3100" }),
    runnerLauncher: { status: () => ({ state: "stopped" }) },
    prototypeListeners: { ensure: vi.fn(async () => ({ origin })) },
  } as unknown as AppDeps
  const headers: Record<string, string> = { host: "localhost:3100" }
  const req = { headers, get: (name: string) => headers[name.toLowerCase()] } as unknown as Request
  return createVersionOrigin(deps).addressOf(req, version)
}

it.each(["http://127.0.0.1:3105", "http://[::1]:3105", "http://localhost:3105"])("gives a laptop %s, which has no key in it", async (origin) => {
  expect(await answerWith(origin)).toEqual({ canShow: true, address: origin })
})

// The name is random, and it alone opens the prototype. Claude would see it, and so would its log.
it("keeps an address to itself when the name in it works like a key", async () => {
  expect(await answerWith("http://abc-0f1e2d3c4b5a.localhost:3105")).toEqual({ canShow: true, address: null })
})
