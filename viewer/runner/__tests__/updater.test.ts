import { mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git } from "../../../src/sync/git"
import { changesPackages, createUpdater, type Updater, type UpdaterDeps } from "../updater"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}

describe("the runner's updater", () => {
  let source: string
  let files: string
  let calls: string[]
  let installWorks: boolean
  let updater: Updater
  let deps: UpdaterDeps

  const save = async (name: string, text: string): Promise<string> => {
    await writeFile(join(source, name), text)
    await git(source, ["add", "."])
    await git(source, ["commit", "-qm", name])
    return git(source, ["rev-parse", "HEAD"])
  }
  const shown = (name: string) => readFile(join(files, name), "utf8")

  beforeEach(async () => {
    source = await mkdtemp(join(tmpdir(), "desde-source-"))
    files = await mkdtemp(join(tmpdir(), "desde-files-"))
    await git(source, ["init", "-q"])
    await git(files, ["init", "-q"])
    await save("package.json", "{}")
    calls = []
    installWorks = true
    deps = {
      files,
      fetch: async () => {
        await git(files, ["fetch", "-q", source, "+HEAD:refs/desde/incoming"])
        return git(files, ["rev-parse", "refs/desde/incoming"])
      },
      install: async () => {
        calls.push(`install ${await shown("package.json")}`)
        const ok = installWorks || !(await shown("package.json")).includes("broken")
        return { ok, log: ok ? "" : "no such package" }
      },
      startServer: async () => void calls.push("start"),
      stopServer: async () => void calls.push("stop"),
    }
    updater = createUpdater(deps)
  })

  it("installs and starts the first time", async () => {
    const status = await updater.update()
    expect(calls).toEqual(["install {}", "start"])
    expect(status).toMatchObject({ installing: false, failed: null, shown: await git(source, ["rev-parse", "HEAD"]) })
  })

  it("only changes files when no package file changed", async () => {
    await updater.update()
    await save("App.tsx", "one")
    calls.length = 0
    await updater.update()
    expect(calls).toEqual([])
    expect(await shown("App.tsx")).toBe("one")
  })

  it("stops, installs and starts again when a package file changed", async () => {
    await updater.update()
    await save("package.json", '{"a":1}')
    calls.length = 0
    await updater.update()
    expect(calls).toEqual(["stop", 'install {"a":1}', "start"])
  })

  it("says when the dev server was replaced, so an open page can load again", async () => {
    expect((await updater.update()).restartedAt).toBeNull()
    await save("App.tsx", "one")
    expect((await updater.update()).restartedAt).toBeNull()
    await save("package.json", '{"a":1}')
    const { restartedAt } = await updater.update()
    expect(Date.parse(restartedAt ?? "")).toBeGreaterThan(0)
    await save("App.tsx", "two")
    expect((await updater.update()).restartedAt).toBe(restartedAt)
    // Also when it came back with the packages from before.
    installWorks = false
    await save("package.json", '{"broken":1}')
    await new Promise((done) => setTimeout(done, 5))
    expect((await updater.update()).restartedAt).not.toBe(restartedAt)
  })

  it("goes back to the last version that worked when the install fails, and recovers", async () => {
    const good = (await updater.update()).shown
    installWorks = false
    const bad = await save("package.json", '{"broken":1}')
    calls.length = 0
    expect(await updater.update()).toMatchObject({ shown: good, failed: { commit: bad, log: "no such package" } })
    expect(calls).toEqual(["stop", 'install {"broken":1}', "install {}", "start"])
    calls.length = 0
    await updater.update()
    expect(calls).toEqual([])
    const fixed = await save("package.json", '{"a":2}')
    expect(await updater.update()).toMatchObject({ shown: fixed, failed: null })
  })

  it("installs again after an install was cut off", async () => {
    await updater.update()
    await git(files, ["update-ref", "-d", "refs/desde/installed"])
    calls.length = 0
    await createUpdater(deps).update()
    expect(calls).toEqual(["install {}", "start"])
  })

  it("fails when the very first install fails", async () => {
    installWorks = false
    await save("package.json", '{"broken":1}')
    await expect(updater.update()).rejects.toThrow("no such package")
  })

  it("does not miss a version that arrives during an update", async () => {
    await updater.update()
    const slow = updater.update()
    const last = await save("App.tsx", "two")
    await Promise.all([slow, updater.update(), updater.update()])
    expect(updater.status().shown).toBe(last)
  })

  it("knows a package file from a normal one", () => {
    expect(changesPackages(["src/App.tsx", "docs/package.json.md"])).toBe(false)
    for (const file of ["package.json", "apps/web/package.json", "pnpm-lock.yaml", ".npmrc"]) {
      expect(changesPackages([file]), file).toBe(true)
    }
  })
})
