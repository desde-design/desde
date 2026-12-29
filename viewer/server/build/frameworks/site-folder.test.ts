/**
 * Finding the output folder when the project does not name one. Each test
 * lays out a checkout, takes the "before the build" snapshot, then writes what
 * a build would, because what the build MADE is the thing being looked for.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { inspectBuild } from "./index"
import { listSiteFolders } from "./site-folder"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })))
})

async function write(root: string, files: string[], content = "x"): Promise<void> {
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true })
    await writeFile(join(root, file), file.endsWith("package.json") ? JSON.stringify({ name: file }) : content)
  }
}

/** Committed files, then the build's, then what the Viewer decides. */
async function detect(committed: string[], built: string[] | null) {
  const root = await mkdtemp(join(tmpdir(), "site-folder-"))
  roots.push(root)
  await write(root, committed)
  // `null` is a project with no build command: everything there is an answer.
  const before = built === null ? new Map() : await listSiteFolders(root)
  // File times on Linux move in steps of a few ms. A real build never ends within the step it began in.
  await new Promise((done) => setTimeout(done, 20))
  await write(root, built ?? [], "built")
  return inspectBuild(root, "", undefined, before)
}

describe("finding the output folder", () => {
  it.each([
    ["Vite", ["index.html", "package.json"], ["dist/index.html", "dist/about/index.html"], "dist"],
    ["Create React App", ["public/index.html"], ["build/index.html"], "build"],
    ["Gatsby, into public", ["package.json"], ["public/index.html"], "public"],
    ["Eleventy", ["src/index.html"], ["_site/index.html"], "_site"],
    ["Angular, nested", ["src/index.html"], ["dist/shop/browser/index.html"], "dist/shop/browser"],
    ["VitePress, hidden", ["docs/index.md"], ["docs/.vitepress/dist/index.html"], "docs/.vitepress/dist"],
    ["a workspace app", ["package.json", "apps/web/index.html", "apps/web/package.json"], ["apps/web/dist/index.html"], "apps/web/dist"],
    ["a folder with a name of its own", ["package.json"], ["website-files/index.html"], "website-files"],
    ["a committed folder the build rewrote", ["dist/index.html", "old/index.html"], ["dist/index.html"], "dist"],
    ["a site beside its test reports", [], ["site/index.html", "coverage/index.html", "playwright-report/index.html"], "site"],
    ["a site beside its component library", [], ["dist/index.html", "storybook-static/index.html"], "dist"],
    ["SvelteKit, beside its own scratch copy", [], ["build/index.html", ".svelte-kit/output/prerendered/pages/index.html"], "build"],
  ])("%s", async (_name, committed, built, expected) => {
    expect(await detect(committed, built)).toMatchObject({ kind: "static", outputDir: join(expected) })
  })

  it("uses the one committed folder when there is no build command", async () => {
    expect(await detect(["site/index.html", "README.md"], null)).toMatchObject({ kind: "static", outputDir: "site" })
  })

  it("never publishes source: a build that made no page is an error, not the committed index.html", async () => {
    const shape = await detect(["apps/web/index.html"], ["lib/index.js"])
    expect(shape).toMatchObject({ kind: "unsupported" })
    expect(shape).toHaveProperty("reason", expect.stringMatching(/did not make a folder with an index\.html.*Output folder in Repository settings/))
  })

  it.each([
    ["a stylesheet", ["site/index.html", "input.css"], ["site/css/style.css"], "site"],
    ["a stylesheet, beside a site it did not touch", ["site/index.html", "old/index.html"], ["site/style.css"], "site"],
  ])("finds a committed page whose build only added %s", async (_name, committed, built, expected) => {
    expect(await detect(committed, built)).toMatchObject({ kind: "static", outputDir: expected })
  })

  it.each([
    ["a package's own source", ["apps/web/index.html", "apps/web/package.json"], ["apps/web/lib/index.js"]],
    ["src", ["src/index.html"], ["src/generated/api.ts"]],
  ])("does not take %s for one, though the build wrote inside it", async (_name, committed, built) => {
    expect(await detect(committed, built)).toMatchObject({ kind: "unsupported" })
  })

  it("does not guess between several, and names them", async () => {
    expect(await detect([], ["apps/b/dist/index.html", "apps/a/dist/index.html"])).toEqual({
      kind: "unsupported",
      reason: `More than one folder could be the finished site: ${join("apps/a/dist")}, ${join("apps/b/dist")}. Set Output folder in Repository settings to the right one.`,
    })
    expect(await detect([], ["dist/index.html", "build/index.html"])).toMatchObject({ kind: "unsupported" })
  })

  it("names only a few when there are many", async () => {
    const shape = await detect([], Array.from({ length: 9 }, (_, i) => `s${i}/index.html`))
    expect(shape).toHaveProperty("reason", expect.stringContaining("s0, s1, s2, s3 and 5 more"))
  })

  it("says so when the site is at the top of the repository, which is never published", async () => {
    for (const shape of [await detect(["index.html", "style.css"], null), await detect([], ["index.html"])]) {
      expect(shape).toHaveProperty("reason", expect.stringMatching(/^The site is at the top of the repository/))
    }
  })

  it("runs a server app in a workspace package, as if that package had been named", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-folder-"))
    roots.push(root)
    await write(root, ["package.json", "apps/web/.next/BUILD_ID", "node_modules/.bin/next"])
    await writeFile(join(root, "apps/web/.next/required-server-files.json"), "{}")
    await writeFile(join(root, "apps/web/package.json"), JSON.stringify({ name: "web", dependencies: { next: "^16.0.0" } }))
    expect(await inspectBuild(root, "")).toMatchObject({ kind: "server", cwd: join("apps/web") })
    expect(await inspectBuild(root, "")).toEqual(await inspectBuild(root, join("apps/web")))

    await write(root, ["apps/docs/dist/index.html"])
    expect(await inspectBuild(root, "")).toHaveProperty("reason", expect.stringContaining(`${join("apps/docs/dist")}, ${join("apps/web")}`))
  })

  it("leaves a named folder alone", async () => {
    const root = await mkdtemp(join(tmpdir(), "site-folder-"))
    roots.push(root)
    await write(root, ["dist/index.html", "other/index.html"])
    expect(await inspectBuild(root, "other")).toMatchObject({ kind: "static", outputDir: "other" })
  })
})
