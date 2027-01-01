/**
 * Build-runner tests against REAL git repositories on disk.
 *
 * A local path is a valid clone source, so the whole clone → install → build
 * → publish chain runs end to end with no GitHub App and no network. That
 * matters for the two security gates below: a mocked symlink proves nothing,
 * because the thing being tested is what the filesystem actually does.
 */
import { execFile } from "node:child_process"
import { promises as fs } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { AssetStore } from "../../shared/assets/types"
import type { BuildStep, Build, Project, ProjectRepoConfig } from "../../shared/storage/types"
import { tmpViewerDataDir } from "../../__tests__/test-config"
import { createInProcessBuildRunner } from "../in-process-build-runner"
import type { BuildLogChunk } from "../types"

const run = promisify(execFile)
const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

async function exists(p: string): Promise<boolean> {
  try {
    await fs.stat(p)
    return true
  } catch {
    return false
  }
}

/** Creates a real git repo whose "build" just copies a prepared tree. */
async function makeRepo(files: Record<string, string>, opts: { symlink?: [string, string] } = {}) {
  const dir = await tempDir("viewer-src-")
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel)
    await fs.mkdir(join(full, ".."), { recursive: true })
    await fs.writeFile(full, content)
  }
  if (opts.symlink) {
    const [linkPath, target] = opts.symlink
    await fs.mkdir(join(dir, linkPath, ".."), { recursive: true }).catch(() => {})
    await fs.symlink(target, join(dir, linkPath))
  }
  await run("git", ["init", "-q", "-b", "main"], { cwd: dir })
  await run("git", ["config", "user.email", "t@t.test"], { cwd: dir })
  await run("git", ["config", "user.name", "T"], { cwd: dir })
  await run("git", ["add", "-A"], { cwd: dir })
  await run("git", ["commit", "-q", "-m", "init"], { cwd: dir })
  return dir
}

function collectingAssets(): AssetStore & { written: Map<string, Buffer>; deleted: string[] } {
  const written = new Map<string, Buffer>()
  const deleted: string[] = []
  return {
    written,
    deleted,
    async put(buildId, relPath, body) {
      written.set(relPath, body)
    },
    async get() {
      return null
    },
    async deleteBuild(buildId) {
      deleted.push(buildId)
      // Mirrors what a real `AssetStore` does — proves cleanup actually
      // reclaims what was published, not merely that the method was called.
      written.clear()
    },
  }
}

const PROJECT = { id: "p1", slug: "s", name: "S" } as unknown as Project
const BUILD = { id: "d1", projectId: "p1" } as unknown as Build

function repoConfig(over: Partial<ProjectRepoConfig> = {}): ProjectRepoConfig {
  return {
    installationId: 1,
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    branch: "main",
    installCommand: "true",
    buildCommand: "true",
    outputDir: "dist",
    ...over,
  }
}

/**
 * Points the runner at a local path instead of github.com, and hands it a
 * stub token. The token minting seam is the ONLY stubbed thing here.
 */
function runnerFor(sourceDir: string, assets: AssetStore, over: Record<string, unknown> = {}) {
  return createInProcessBuildRunner({
    assets,
    githubApp: {
      async createInstallationToken() {
        return { token: "ghs_SUPERSECRET_TOKEN_VALUE", expiresAt: new Date(Date.now() + 3600e3).toISOString() }
      },
      async listInstallations() {
        return []
      },
      async listInstallationRepos() {
        return []
      },
      async findRepo() {
        return null
      },
    } as never,
    // Keeps the real clone/checkout/publish code path — only the URL differs.
    cloneUrlFor: () => sourceDir,
    checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
    ...over,
  } as never)
}

async function build(
  sourceDir: string,
  config: ProjectRepoConfig,
  assets = collectingAssets(),
  over: Record<string, unknown> = {},
  commitSha?: string,
) {
  const logs: BuildLogChunk[] = []
  let steps: BuildStep[] = []
  const result = await runnerFor(sourceDir, assets, over).run({
    project: PROJECT,
    repo: config,
    build: BUILD,
    ...(commitSha !== undefined ? { commitSha } : {}),
    onLog: (c) => logs.push(c),
    onSteps: (s) => (steps = s),
  })
  return { result, assets, steps, log: logs.map((l) => l.text).join("") }
}

describe("in-process build runner", () => {
  it("clones a repo under the name it has on GitHub now", async () => {
    const src = await makeRepo({ "dist/index.html": "<h1>hi</h1>" })
    const asked: unknown[] = []
    const cloned: string[] = []
    const { result, log } = await build(src, repoConfig({ repoId: 7 }), collectingAssets(), {
      githubApp: {
        createInstallationToken: async () => ({ token: "t", expiresAt: "" }),
        findRepo: async (...args: unknown[]) => {
          asked.push(args)
          return { id: 7, owner: "acme", name: "renamed" }
        },
      },
      cloneUrlFor: (r: ProjectRepoConfig) => {
        cloned.push(`${r.owner}/${r.name}`)
        return src
      },
    })
    expect(result.ok).toBe(true)
    expect(asked).toEqual([[1, expect.objectContaining({ repoId: 7 })]])
    expect(cloned).toEqual(["acme/renamed"])
    expect(log).toContain("Cloning acme/renamed @ main")
  })

  it("clones, builds, and publishes a real repo", async () => {
    const src = await makeRepo({
      "dist/index.html": "<!doctype html><title>hi</title>",
      "dist/assets/app.js": "console.log(1)",
    })
    const { result, assets } = await build(src, repoConfig())
    expect(result.ok).toBe(true)
    expect(result.fileCount).toBe(2)
    expect(assets.written.has("index.html")).toBe(true)
    expect(assets.written.has("assets/app.js")).toBe(true)
    expect(result.commitSha).toMatch(/^[0-9a-f]{40}$/)
    // The subject line, captured at the same moment as the sha — `makeRepo`
    // commits with `-m "init"`.
    expect(result.commitMessage).toBe("init")
  })

  it("builds the branch it was started for, not the one the project opens", async () => {
    const src = await makeRepo({ "dist/index.html": "main" })
    await run("git", ["checkout", "-q", "-b", "feature/x"], { cwd: src })
    await fs.writeFile(join(src, "dist/index.html"), "feature")
    await run("git", ["commit", "-q", "-am", "feature work"], { cwd: src })
    await run("git", ["checkout", "-q", "-"], { cwd: src })
    const assets = collectingAssets()
    let log = ""
    const result = await runnerFor(src, assets).run({
      project: PROJECT,
      repo: repoConfig(),
      build: { ...BUILD, branch: "feature/x" },
      onLog: (c) => (log += c.text),
    })
    expect(result.commitMessage).toBe("feature work")
    expect(assets.written.get("index.html")?.toString()).toBe("feature")
    expect(log).toContain("@ feature/x")
  })

  /**
   * A `server`-shaped build (Task 3) skips the asset store entirely and
   * keeps the checkout on disk instead, under `checkoutsRoot`, so the process
   * manager (a later task) has a real working tree to run `serverStart` in.
   */
  it("keeps the checkout and records serverStart for a server-shaped build", async () => {
    const src = await makeRepo({ "package.json": "{}" })
    const checkoutsRoot = await tempDir("viewer-checkouts-")
    const { result } = await build(src, repoConfig(), collectingAssets(), {
      checkoutsRoot,
      adapters: [
        {
          id: "fake",
          inspectBuild: async () => ({ kind: "server", start: ["node", "server.js"], reason: "fake" }),
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(result.serve).toBe("server")
    expect(result.serverStart).toEqual(["node", "server.js"])
    expect(await exists(join(checkoutsRoot, BUILD.id, "package.json"))).toBe(true)
  })

  /**
   * Codex round 4, Fix 3. `BuildShape`'s server variant carries an optional
   * `prepare(checkoutRoot)` (Next's standalone output uses it to copy
   * `static/` and `public/` alongside the standalone server — see
   * `frameworks/next.ts`). The runner must AWAIT it, and it must run before
   * the checkout is kept, so `prepare`'s own writes land inside the checkout
   * the process manager later runs — not lost, and not racing the move.
   *
   * Proven the same way the `checkoutsRoot`-existence assertion above
   * proves the checkout itself survived: `prepare` writes a marker file,
   * and this asserts the marker is present in the FINAL kept checkout
   * location, not merely that `prepare` was called.
   */
  it("awaits the adapter's prepare() and keeps what it wrote, before the checkout is moved into place", async () => {
    const src = await makeRepo({ "package.json": "{}" })
    const checkoutsRoot = await tempDir("viewer-checkouts-")
    let prepareCalledWith: string | null = null
    const { result } = await build(src, repoConfig(), collectingAssets(), {
      checkoutsRoot,
      adapters: [
        {
          id: "fake",
          inspectBuild: async () => ({
            kind: "server",
            start: ["node", "server.js"],
            reason: "fake",
            prepare: async (root: string) => {
              prepareCalledWith = root
              await fs.writeFile(join(root, "prepared.marker"), "ok")
            },
          }),
        },
      ],
    })
    expect(result.ok).toBe(true)
    expect(prepareCalledWith).not.toBeNull()
    expect(await exists(join(checkoutsRoot, BUILD.id, "prepared.marker"))).toBe(true)
  })

  /**
   * Codex round 15, Fix 3. An adapter that detected a server build it
   * cannot actually RUN (its launcher binary is missing) reports `{ kind:
   * "unsupported" }` instead of a `server` shape it knows is broken. The
   * runner treats it as an ordinary build failure: the checkout is not
   * kept, the reason is the last line of the build log, and the result is
   * a failed build — not a `deployed` one that would ENOENT on its first
   * cold start.
   */
  it("fails the build when the framework adapter reports an unsupported shape", async () => {
    const src = await makeRepo({ "package.json": "{}" })
    const checkoutsRoot = await tempDir("viewer-checkouts-")
    const { result, log } = await build(src, repoConfig(), collectingAssets(), {
      checkoutsRoot,
      adapters: [
        {
          id: "fake",
          inspectBuild: async () => ({
            kind: "unsupported",
            reason: "This fake framework build needs a binary this checkout does not have.",
          }),
        },
      ],
    })
    expect(result.ok).toBe(false)
    expect(result.failureReason).toBe("This fake framework build needs a binary this checkout does not have.")
    // The reason is the LAST line of the build log — the same place every
    // other failure's reason lands (`fail()`'s own `say`).
    expect(log.trim().split("\n").pop()).toBe(
      "This fake framework build needs a binary this checkout does not have.",
    )
    expect(await exists(join(checkoutsRoot, BUILD.id))).toBe(false)
  })

  it.each([
    ["install", { installCommand: "" }, ["Clone", "Build", "Publish"], /No install command, so nothing to install/],
    ["build", { buildCommand: "  " }, ["Clone", "Install", "Publish"], /No build command, so nothing to build/],
    ["both", { installCommand: "", buildCommand: "" }, ["Clone", "Publish"], /nothing to install[\s\S]*nothing to build/],
  ])("skips a step whose command is empty, and does not claim it ran: %s", async (_name, commands, ran, says) => {
    const src = await makeRepo({ "site/index.html": "<h1>plain</h1>" })
    const { result, assets, log, steps } = await build(src, repoConfig({ ...commands, outputDir: "site" }))
    expect(result.ok).toBe(true)
    expect(assets.written.has("index.html")).toBe(true)
    expect(steps.map((s) => s.name)).toEqual(ran)
    expect(steps.every((s) => s.status === "succeeded")).toBe(true)
    expect(log).toMatch(says)
  })

  it("finds the output folder when none is set, and says which it used", async () => {
    const src = await makeRepo({ "index.html": "source", "old/index.html": "committed" })
    const { result, assets, log } = await build(
      src,
      repoConfig({ outputDir: "", buildCommand: "mkdir -p build && echo made > build/index.html" }),
    )
    expect(result.ok).toBe(true)
    expect(assets.written.get("index.html")?.toString()).toBe("made\n")
    expect(log).toContain("Publishing build (found automatically)")
  })

  it("counts a page the install step made", async () => {
    const src = await makeRepo({ "README.md": "x" })
    const config = { outputDir: "", installCommand: "mkdir dist && echo hi > dist/index.html", buildCommand: "true" }
    const { result } = await build(src, repoConfig(config))
    expect(result.failureReason ?? null).toBeNull()
    expect(result.ok).toBe(true)
  })

  it.each([
    ["no folder", {}, "true", /did not make a folder with an index\.html/],
    ["several", {}, "mkdir a b && touch a/index.html b/index.html", /More than one folder.*: a, b\./],
    ["the named one is missing", { outputDir: "dist" }, "true", /Output folder "dist" does not exist after the build/],
    ["the named one has no page", { outputDir: "dist" }, "mkdir dist && touch dist/a.js", /Output folder "dist" has no index\.html/],
  ])("points at the setting when the output folder is the problem: %s", async (_name, config, buildCommand, says) => {
    const src = await makeRepo({ "README.md": "x" })
    const { result, log } = await build(src, repoConfig({ outputDir: "", ...config, buildCommand }))
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(says)
    expect(result.failureReason).toContain("Repository settings")
    expect(log.trimEnd().endsWith(result.failureReason!)).toBe(true)
  })

  it("fails a build whose output has no index.html at its root", async () => {
    const src = await makeRepo({ "dist/main.js": "x" })
    const { result } = await build(src, repoConfig())
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/index\.html/)
  })

  // viewer-membership row 7: this lane used to "quietly lose" the
  // root-absolute asset scan the upload lane already ran (see
  // `publish-output.ts`'s own header comment) — both lanes now share
  // `scanOutputTreeForRootAbsoluteAssets`, run here against the REAL output
  // tree the build just produced on disk.
  it("records a root-absolute asset warning on a build whose output bakes one", async () => {
    const src = await makeRepo({
      "dist/index.html": '<!doctype html><html><body><script src="/assets/app.js"></script></body></html>',
      "dist/assets/app.js": "console.log(1)",
    })
    const { result, log } = await build(src, repoConfig())
    expect(result.ok).toBe(true)
    expect(result.warnings).toEqual([
      {
        kind: "root-absolute-assets",
        summary: "1 root-absolute asset reference found in 1 file",
        findings: [{ file: "index.html", kind: "html-attr", sample: '<script src="/assets/app.js">' }],
      },
    ])
    expect(log).toMatch(/Warning: 1 root-absolute asset reference/)
  })

  it("records warnings: null for a build with no root-absolute references", async () => {
    const src = await makeRepo({
      "dist/index.html": '<!doctype html><html><body><script src="./assets/app.js"></script></body></html>',
      "dist/assets/app.js": "console.log(1)",
    })
    const { result } = await build(src, repoConfig())
    expect(result.ok).toBe(true)
    expect(result.warnings).toBeNull()
  })

  // MINOR 3 (coordinator review round 1) — mirrors the upload lane's
  // "completes the upload successfully even if the reference scan fails"
  // test: a scan bug must not turn a successful build into a reported
  // failure. `publishOutputDir` reads each of the 1 output file's bytes
  // once (call 1); the scan then re-reads that same recognized-extension
  // file as text (call 2) — make that call throw.
  it("completes the build successfully even if the reference scan fails", async () => {
    const src = await makeRepo({
      "dist/index.html": '<!doctype html><html><body><script src="/assets/app.js"></script></body></html>',
    })
    let readCount = 0
    const originalReadFile = fs.readFile
    const readFileSpy = vi.spyOn(fs, "readFile").mockImplementation(async (...args) => {
      readCount += 1
      if (readCount > 1) throw new Error("simulated scan failure")
      return originalReadFile.apply(fs, args)
    })

    try {
      const { result, log } = await build(src, repoConfig())
      expect(result.ok).toBe(true)
      expect(result.warnings).toBeNull()
      expect(log).toMatch(/Published 1 files/)
      expect(log).not.toMatch(/Warning:/)
    } finally {
      readFileSpy.mockRestore()
    }
  })

  /**
   * G1 — the headline gate. Phase 3c-1 validates the REQUEST-supplied half of
   * `outputDir`; it cannot validate repo CONTENT. This repo commits `dist` as
   * a symlink to `/`, with a completely legitimate `outputDir: "dist"`.
   * A REAL symlink, in a REAL git repo — a mock would prove nothing here.
   */
  it("refuses an outputDir that is a symlink escaping the checkout", async () => {
    const src = await makeRepo({ "README.md": "x" }, { symlink: ["dist", "/"] })
    const { result } = await build(src, repoConfig())
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/outside the repository/)
  })

  it("refuses a symlink INSIDE the output tree rather than silently skipping it", async () => {
    const src = await makeRepo(
      { "dist/index.html": "<!doctype html>" },
      { symlink: ["dist/secrets", "/etc/passwd"] },
    )
    const { result, assets } = await build(src, repoConfig())
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/symlink/)
    // And nothing from the escaping tree was published on the way to failing.
    expect(assets.written.has("secrets")).toBe(false)
  })

  /**
   * The viewer process holds VIEWER_GITHUB_APP_PRIVATE_KEY,
   * VIEWER_SESSION_SECRET and VIEWER_ADMIN_TOKEN. `spawn`'s DEFAULT is to
   * hand all of it to `npm run build` from an arbitrary repo.
   */
  it("does not leak the viewer's environment into the build", async () => {
    process.env.VIEWER_TEST_SENTINEL = "must-not-appear-in-build"
    try {
      const src = await makeRepo({ "package.json": "{}" })
      const { result, assets } = await build(
        src,
        repoConfig({
          buildCommand: 'mkdir -p dist && printf "<!doctype html>" > dist/index.html && env > dist/env.txt',
        }),
      )
      expect(result.ok).toBe(true)
      const captured = assets.written.get("env.txt")?.toString("utf8") ?? ""
      expect(captured).not.toContain("must-not-appear-in-build")
      expect(captured).not.toContain("VIEWER_TEST_SENTINEL")
      // Sanity: the allowlist really did reach the child, so a passing
      // assertion above cannot be "env produced nothing at all".
      expect(captured).toContain("CI=true")
    } finally {
      delete process.env.VIEWER_TEST_SENTINEL
    }
  })

  /**
   * REGRESSION (2026-08-08, found by the end-to-end run, not by this suite).
   *
   * `buildEnv` hardcoded `NODE_ENV=production` for EVERY step. **npm** reads
   * that as `--omit=dev`, so the install step skipped devDependencies — which
   * is exactly where `vite`, `@vitejs/plugin-react` and `typescript` live in a
   * standard Vite project. Every such build then died with `Cannot find
   * package 'vite'`, and the error read like the repo's fault.
   *
   * Scope, measured (an earlier version of this comment overstated it): pnpm
   * >=10 and Yarn Berry ignore NODE_ENV for this purpose and install devDeps
   * anyway. The affected population is npm-installed repos — which is still
   * every repo using the default `installCommand: "npm ci"`.
   *
   * This suite missed it because its fixtures use `installCommand: "true"` —
   * no real package manager ever ran. These two tests assert the env each
   * step actually receives, which is the observable that was wrong.
   */
  it("does NOT set NODE_ENV=production for the install step (it would omit devDependencies)", async () => {
    const src = await makeRepo({ "package.json": "{}" })
    const { result, assets } = await build(
      src,
      repoConfig({
        // The install step runs in the checkout, so stash its env where the
        // build step can copy it into the published output for inspection.
        installCommand: "env > .install-env.txt",
        buildCommand: 'mkdir -p dist && printf "<!doctype html>" > dist/index.html && cp .install-env.txt dist/install-env.txt',
      }),
    )
    expect(result.ok).toBe(true)
    const installEnv = assets.written.get("install-env.txt")?.toString("utf8") ?? ""
    // Sanity first: the allowlist reached the install child at all, so a
    // passing assertion below cannot be "env produced nothing".
    expect(installEnv).toContain("CI=true")
    expect(installEnv).not.toMatch(/^NODE_ENV=/m)
  })

  it("DOES set NODE_ENV=production for the build step", async () => {
    const src = await makeRepo({ "package.json": "{}" })
    const { result, assets } = await build(
      src,
      repoConfig({
        buildCommand: 'mkdir -p dist && printf "<!doctype html>" > dist/index.html && env > dist/build-env.txt',
      }),
    )
    expect(result.ok).toBe(true)
    const buildEnvCaptured = assets.written.get("build-env.txt")?.toString("utf8") ?? ""
    expect(buildEnvCaptured).toContain("CI=true")
    expect(buildEnvCaptured).toMatch(/^NODE_ENV=production$/m)
  })

  it("never writes the installation token into the build log", async () => {
    const src = await makeRepo({ "dist/index.html": "<!doctype html>" })
    const { result, log } = await build(src, repoConfig({ buildCommand: "env | grep -i author || true" }))
    expect(result.ok).toBe(true)
    expect(log).not.toContain("ghs_SUPERSECRET_TOKEN_VALUE")
  })

  it("times out a hanging build and reports it as a failure", async () => {
    const src = await makeRepo({ "dist/index.html": "<!doctype html>" })
    const { result } = await build(src, repoConfig({ buildCommand: "sleep 30" }), collectingAssets(), {
      timeoutMs: 3_000,
    })
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/timed out/i)
  }, 30_000)

  /**
   * MOD-122 S0. The failed-build banner sends people to this log, and a
   * step cut off by a shutdown is reported by `execStep` as a timeout.
   */
  it("says the restart stopped it, not a timeout, when the Viewer shuts down mid-step", async () => {
    const src = await makeRepo({ "dist/index.html": "<!doctype html>" })
    const controller = new AbortController()
    let log = ""
    const result = await runnerFor(src, collectingAssets(), {}).run({
      project: PROJECT,
      repo: repoConfig({ installCommand: "sleep 30" }),
      build: BUILD,
      signal: controller.signal,
      onLog: (c) => {
        log += c.text
        if (c.text.includes("Installing dependencies")) setTimeout(() => controller.abort(), 200)
      },
    })
    expect(result.ok).toBe(false)
    expect(log).toContain("Build interrupted by a server restart.")
    expect(log).not.toMatch(/timed out/i)
  }, 30_000)

  /**
   * MOD-122 S0. The reason is stored and emailed now, so it needs the same
   * scrub the log gets. The commit in "Commit X not found" comes from the
   * request, which is the one way caller text reaches a reason.
   */
  it("redacts the token from the failure reason, not only from the log", async () => {
    const src = await makeRepo({ "dist/index.html": "<!doctype html>" })
    const { result } = await build(src, repoConfig(), collectingAssets(), {}, "ghs_SUPERSECRET_TOKEN_VALUE")
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/^Commit .* not found$/)
    expect(result.failureReason).not.toContain("ghs_SUPERSECRET_TOKEN_VALUE")
  })

  it("reports a failing build command rather than publishing a stale tree", async () => {
    const src = await makeRepo({ "dist/index.html": "<!doctype html>" })
    const { result, assets } = await build(src, repoConfig({ buildCommand: "exit 3" }))
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/Build failed/)
    expect(assets.written.size).toBe(0)
  })

  /**
   * K01/S5 — a build that fails PARTWAY THROUGH publish (over the total-
   * output-bytes cap) must not strand whatever it already wrote to the
   * asset store. `index.html` sorts before `zzz-big.txt`
   * (`collectOutputFiles` publishes in sorted order), so `index.html`
   * publishes successfully before the cap trips on the second file —
   * proving `fail()` reclaims a REAL partial publish, not just a
   * before-anything-was-written failure.
   */
  it("cleans up assets already published when the output exceeds the total-bytes cap partway through", async () => {
    const src = await makeRepo({
      "dist/index.html": "<!doctype html>",
      "dist/zzz-big.txt": "x".repeat(1000),
    })
    const { result, assets } = await build(src, repoConfig(), collectingAssets(), {
      maxTotalOutputBytes: 100,
    })
    expect(result.ok).toBe(false)
    expect(result.failureReason).toMatch(/exceeds the/i)
    expect(assets.deleted).toEqual([BUILD.id])
    // The index.html that DID publish before the cap tripped is gone too.
    expect(assets.written.size).toBe(0)
  })
})

/** What every queue test below starts: the branch tip, by nobody in particular. */
const BRANCH_BUILD = { commitSha: null, startedByUserId: null }

describe("build queue", () => {
  it("refuses a second concurrent build and names the one already running", async () => {
    const { createBuildQueue, BuildInProgressError } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "q1", name: "Q", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          await gate
          return { ok: true, commitSha: "abc", commitMessage: null, fileCount: 1, serve: "static", serverStart: null }
        },
      },
    })

    const first = await queue.start(project.id, BRANCH_BUILD)
    await expect(queue.start(project.id, BRANCH_BUILD)).rejects.toBeInstanceOf(BuildInProgressError)
    // The refusal carries the in-flight id, so a caller can watch the build
    // that already exists instead of being told only "no".
    await queue.start(project.id, BRANCH_BUILD).catch((e) => expect(e.buildId).toBe(first))
    release()
    await new Promise((r) => setTimeout(r, 50))
    // ...and once it finishes, the project is buildable again.
    await expect(queue.start(project.id, BRANCH_BUILD)).resolves.toBeTypeOf("string")
    await queue.shutdown()
  })

  /**
   * Codex round 13. For a server build the runner moves the checkout under
   * `checkoutsRoot` BEFORE the queue writes the build and project rows.
   * A failure at either write used to mark the row failed and walk away, so
   * the checkout stayed on disk under a build nobody can reach — and a
   * later prune counted that directory as the retained previous checkout and
   * deleted the last good one in its place.
   */
  /**
   * Codex round 25. A storage outage that fails the activation fails the
   * failure record too, and the discard used to sit after that write, so
   * the kept checkout stayed on disk to displace a real rollback checkout at
   * the next prune.
   */
  it("removes the checkout even when recording the failure fails as well", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { checkoutDirFor } = await import("../checkouts")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "act2", name: "Act", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())
    const checkoutsRoot = await tempDir("viewer-checkouts-")
    // Every terminal write fails: the activation and the failure record.
    const original = storage.updateBuild.bind(storage)
    storage.updateBuild = (id, patch) =>
      patch.status === "deployed" || patch.status === "failed"
        ? Promise.reject(new Error("storage is down"))
        : original(id, patch)
    storage.failBuild = () => Promise.reject(new Error("storage is down"))

    const forgotten: string[] = []
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot,
      afterCheckoutRemove: async (id) => {
        forgotten.push(id)
      },
      runner: {
        async run({ build }) {
          await fs.mkdir(checkoutDirFor(checkoutsRoot, build.id), { recursive: true })
          return {
            ok: true,
            commitSha: "abc",
            commitMessage: null,
            fileCount: 1,
            serve: "server",
            serverStart: ["node", "server.js"],
          }
        },
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 50))
    await queue.shutdown()
    errors.mockRestore()

    const left = await fs.stat(checkoutDirFor(checkoutsRoot, id)).then(
      () => true,
      () => false,
    )
    expect(left).toBe(false)
    expect(forgotten).toContain(id)
  })

  it("removes the checkout and forgets the build when the activation write fails", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { checkoutDirFor } = await import("../checkouts")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "act1", name: "Act", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())
    const checkoutsRoot = await tempDir("viewer-checkouts-")
    // The second of the two activation writes: the build row is already
    // `deployed` when this rejects, which is the worse half of the window.
    storage.activateBuild = () => Promise.reject(new Error("storage is down"))

    const forgotten: string[] = []
    const errors = vi.spyOn(console, "error").mockImplementation(() => {})
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot,
      afterCheckoutRemove: async (id) => {
        forgotten.push(id)
      },
      runner: {
        async run({ build }) {
          // What a real server build has already done by the time it returns.
          await fs.mkdir(checkoutDirFor(checkoutsRoot, build.id), { recursive: true })
          return {
            ok: true,
            commitSha: "abc",
            commitMessage: null,
            fileCount: 1,
            serve: "server",
            serverStart: ["node", "server.js"],
          }
        },
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 50))
    await queue.shutdown()
    errors.mockRestore()

    expect((await storage.getBuild(id))?.status).toBe("failed")
    const left = await fs.stat(checkoutDirFor(checkoutsRoot, id)).then(
      () => true,
      () => false,
    )
    expect(left, "the failed activation left its checkout on disk").toBe(false)
    expect(forgotten).toEqual([id])
  })

  it("writes the runner's warnings onto the build once a build succeeds", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "warn1", name: "Warn", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const warnings = [
      {
        kind: "root-absolute-assets" as const,
        summary: "1 root-absolute asset reference found in 1 file",
        findings: [{ file: "index.html", kind: "html-attr" as const, sample: '<script src="/a.js">' }],
      },
    ]
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          return {
            ok: true,
            commitSha: "abc",
            commitMessage: null,
            fileCount: 1,
            warnings,
            serve: "static",
            serverStart: null,
          }
        },
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 50))
    await queue.shutdown()

    expect((await storage.getBuild(id))?.warnings).toEqual(warnings)
  })

  it("writes warnings: null when the runner reports none", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "warn2", name: "Warn2", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          return { ok: true, commitSha: "abc", commitMessage: null, fileCount: 1, serve: "static", serverStart: null }
        },
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 50))
    await queue.shutdown()

    expect((await storage.getBuild(id))?.warnings).toBeNull()
  })

  /**
   * K01 — the per-project check above stops the SAME project racing itself;
   * this is the GLOBAL cap across every project (`MAX_GLOBAL_CONCURRENT_BUILDS`,
   * currently 2), which is what actually bounds a webhook fan-out or several
   * owners clicking "Build" at once.
   */
  it("refuses a build past MAX_GLOBAL_CONCURRENT_BUILDS regardless of project", async () => {
    const { createBuildQueue, BuildQueueFullError, MAX_GLOBAL_CONCURRENT_BUILDS } = await import(
      "../build-queue"
    )
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const projects = await Promise.all(
      Array.from({ length: MAX_GLOBAL_CONCURRENT_BUILDS + 1 }, async (_, i) => {
        const p = await storage.createProject({ slug: `g${i}`, name: "G", repoUrl: null })
        await storage.setProjectRepoConfig(p.id, repoConfig())
        return p
      }),
    )

    let release: () => void = () => {}
    const gate = new Promise<void>((r) => (release = r))
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          await gate
          return { ok: true, commitSha: "abc", commitMessage: null, fileCount: 1, serve: "static", serverStart: null }
        },
      },
    })

    // Fill every global slot, each on a DIFFERENT project (so the per-project
    // check never fires — only the global cap can be what refuses the next one).
    for (let i = 0; i < MAX_GLOBAL_CONCURRENT_BUILDS; i++) {
      await queue.start(projects[i].id, BRANCH_BUILD)
    }
    const overflowProject = projects[MAX_GLOBAL_CONCURRENT_BUILDS]
    await expect(queue.start(overflowProject.id, BRANCH_BUILD)).rejects.toBeInstanceOf(BuildQueueFullError)
    // Rejected BEFORE any storage write for the overflow project — no
    // build row was created for a build that never ran.
    expect(await storage.listBuilds(overflowProject.id)).toEqual([])

    release()
    await new Promise((r) => setTimeout(r, 50))
    // Once a slot frees up, the overflow project can build.
    await expect(queue.start(overflowProject.id, BRANCH_BUILD)).resolves.toBeTypeOf("string")
    await queue.shutdown()
  })

  /**
   * S5 — the build lane leaked identically to the upload lane: every
   * push-triggered rebuild stranded the PREVIOUS build's assets
   * forever. Same asset-only sweep, run right after `activeBuildId`
   * flips to the new build.
   */
  it("reclaims a superseded build's assets once it falls off the retention window", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { BUILD_RETENTION_COUNT } = await import("../publish-output")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "gc1", name: "GC", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const assets = collectingAssets()
    // Each build's `put` writes into the SAME shared map keyed by relPath
    // only, so track which build id is "current" to assert against —
    // simpler: just record every buildId `deleteBuild` is called
    // with, which is what retention actually does.
    // Codex round 32: the listener pinned to the pruned build is
    // closed through this hook before its assets go.
    const closed: string[] = []
    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets,
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      beforeAssetsRemove: async (id) => {
        closed.push(id)
      },
      runner: {
        async run() {
          return { ok: true, commitSha: "abc", commitMessage: null, fileCount: 1, serve: "static", serverStart: null }
        },
      },
    })

    const rounds = BUILD_RETENTION_COUNT + 1
    const ids: string[] = []
    for (let i = 0; i < rounds; i++) {
      // Refused until the build before it is finished.
      ids.push(await vi.waitFor(() => queue.start(project.id, BRANCH_BUILD), 10_000))
    }
    await vi.waitFor(() => expect(assets.deleted).toContain(ids[0]), 10_000)
    await queue.shutdown()

    // The oldest build's assets were reclaimed once it fell out of the
    // retention window; the rest were not.
    expect(assets.deleted).toContain(ids[0])
    expect(assets.deleted).not.toContain(ids[ids.length - 1])
    expect(closed).toContain(ids[0])
    expect(closed).not.toContain(ids[ids.length - 1])
  })

  it("marks an interrupted build failed on shutdown rather than leaving it building forever", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "q2", name: "Q", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        run: (req) =>
          new Promise((resolveRun) => {
            req.signal?.addEventListener("abort", () =>
              resolveRun({
                ok: false,
                commitSha: null,
                commitMessage: null,
                fileCount: 0,
                failureReason: "aborted",
                serve: "static",
                serverStart: null,
              }),
            )
          }),
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    expect((await storage.getBuild(id))?.status).toBe("building")
    await queue.shutdown()
    expect((await storage.getBuild(id))?.status).toBe("failed")
  })

  /**
   * Found by a LIVE build, not by a test: the runner resolved the sha, put it
   * in its result, and the queue dropped it — so a branch-triggered
   * build permanently recorded `commitSha: null` and nothing could say
   * what was actually deployed. The earlier queue tests passed because they
   * used a stub returning a sha and never asserted it reached storage.
   */
  it("records the RESOLVED commit sha, not the requested one", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "q4", name: "Q", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          return {
            ok: true,
            commitSha: "0123456789abcdef0123456789abcdef01234567",
            commitMessage: null,
            fileCount: 1,
            serve: "static",
            serverStart: null,
          }
        },
      },
    })
    // Triggered on a BRANCH — no sha is known at create time.
    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 300))
    const d = await storage.getBuild(id)
    expect(d?.commitSha).toBe("0123456789abcdef0123456789abcdef01234567")
    expect(d?.status).toBe("deployed")
    await queue.shutdown()
  })

  it("does not clobber the streamed log when writing the terminal status", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "q3", name: "Q", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run(req) {
          req.onLog({ stream: "stdout", text: "streamed-line\n" })
          return { ok: true, commitSha: "abc", commitMessage: null, fileCount: 1, serve: "static", serverStart: null }
        },
      },
    })
    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 500))
    expect((await storage.getBuild(id))?.buildLog).toContain("streamed-line")
    expect((await storage.getBuild(id))?.status).toBe("deployed")
    await queue.shutdown()
  })

  it("records serve and serverStart on the build when the runner reports a server build", async () => {
    const { createBuildQueue } = await import("../build-queue")
    const { InMemoryStorage } = await import("../../shared/storage/in-memory-storage")
    const storage = new InMemoryStorage()
    const project = await storage.createProject({ slug: "q5", name: "Q", repoUrl: null })
    await storage.setProjectRepoConfig(project.id, repoConfig())

    const queue = createBuildQueue({
      storage,
      emailConfigured: () => false,
      assets: collectingAssets(),
      checkoutsRoot: join(tmpViewerDataDir(), "checkouts"),
      runner: {
        async run() {
          return {
            ok: true,
            commitSha: "abc",
            commitMessage: null,
            fileCount: 0,
            warnings: null,
            serve: "server",
            serverStart: ["node", "server.js"],
          }
        },
      },
    })

    const id = await queue.start(project.id, BRANCH_BUILD)
    await new Promise((r) => setTimeout(r, 50))
    await queue.shutdown()

    const d = await storage.getBuild(id)
    expect(d?.serve).toBe("server")
    expect(d?.serverStart).toEqual(["node", "server.js"])
  })
})
