import request from "supertest"
import { beforeAll, describe, expect, it } from "vitest"
import { listAddresses } from "../api"
import { loadConfig } from "../config"
import { sessionCookieName, signSessionId } from "../auth/session-cookie"
import type { AppDeps as RealAppDeps } from "../create-app"
import { InMemoryStorage } from "../shared/storage/in-memory-storage"
import type { InstanceRole } from "../shared/storage/types"
import { createSwappableApp } from "./swappable-app"
import { createApp, type AppDeps } from "./test-app"
import { tmpViewerDataDir } from "./test-config"
import { testGithubRuntime } from "./test-github-runtime"
import { upsertTestUser } from "./user-fixtures"

const config = loadConfig({
  VIEWER_DATA_DIR: tmpViewerDataDir(),
  VIEWER_SESSION_SECRET: "a-secret",
  VIEWER_PUBLIC_URL: "http://desde.test",
})
const storage = new InMemoryStorage()
const deps: AppDeps = {
  storage,
  config,
  bridgeScript: "",
  github: testGithubRuntime({ overrides: { appClient: {} as never } }),
  assets: { put: async () => {}, get: async () => null, deleteBuild: async () => {} },
}
const stable = createSwappableApp()
stable.use(createApp(deps))
const addresses = listAddresses(deps as RealAppDeps)

let projectId = ""
const cookies: Partial<Record<InstanceRole, string>> = {}

beforeAll(async () => {
  projectId = (await storage.createProject({ slug: "northwind", name: "Northwind", access: "all-members" })).id
  for (const role of ["editor", "viewer"] as const) {
    const user = await upsertTestUser(storage, {
      provider: "github", providerUserId: role, email: `${role}@example.com`, displayName: role, avatarUrl: "", role,
    })
    const session = await storage.createSession({ userId: user.id, expiresAt: new Date(Date.now() + 60_000).toISOString() })
    cookies[role] = `${sessionCookieName(false)}=${signSessionId(config.sessionSecret, session.id)}`
  }
})

const ask = (method: (typeof addresses)[number]["method"], path: string, role?: InstanceRole) => {
  const url = `/api/v1${path.replace("/projects/:id", `/projects/${projectId}`).replace(/:\w+/g, "x")}`
  const asked = request(stable.app)[method](url)
  return role ? asked.set("Cookie", cookies[role]!) : asked
}
const of = (...who: string[]) => addresses.filter((a) => who.includes(a.who)).map((a) => [a.method, a.path] as const)

describe("the list of addresses", () => {
  it("names each address once", () => {
    const all = addresses.map(({ method, path }) => `${method} ${path}`)
    expect(all.filter((a, i) => all.indexOf(a) !== i)).toEqual([])
    expect(all).toHaveLength(86)
  })
  it.each(of("signed in", "can open", "signed in and can open", "can comment", "can manage", "its owner", "editors", "admins", "the plugin"))(
    "%s %s refuses somebody without an account", async (method, path) => {
      const res = await ask(method, path)
      expect([401, 403, 404]).toContain(res.status)
      expect(res.body.error).not.toMatch(/^Not found: /)
    })
  it.each(of("can manage", "editors", "admins"))("%s %s refuses a Viewer", async (method, path) => {
    const res = await ask(method, path, "viewer")
    expect([403, 404], JSON.stringify(res.body)).toContain(res.status)
  })
  it.each(of("admins"))("%s %s refuses an Editor", async (method, path) => {
    expect([403, 404]).toContain((await ask(method, path, "editor")).status)
  })
})
