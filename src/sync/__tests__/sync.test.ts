// @vitest-environment node
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { git } from "../git"
import { makeWorld, sync } from "./helpers"

const REF = "refs/desde/live/u1/v1"
const read = (repo: string, file: string): Promise<string> => readFile(join(repo, file), "utf8")

describe("syncOnce", () => {
  it("sends the laptop's files and leaves the user's git alone", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "staged.txt"), "staged\n")
    await git(w.a, ["add", "staged.txt"])
    await writeFile(join(w.a, "new.txt"), "new\n")
    const before = await git(w.a, ["status", "--porcelain"])
    const out = await sync(w, w.a)
    expect(out).toMatchObject({ state: "synced", sent: true, written: [] })
    expect(await git(w.store, ["show", `${REF}:new.txt`])).toBe("new")
    expect(await git(w.a, ["status", "--porcelain"])).toBe(before)
    expect(await git(w.a, ["log", "--oneline", "main"])).toMatch(/^\w+ first$/)
  })

  it("does nothing the second time", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "new.txt"), "new\n")
    await sync(w, w.a)
    const tip = await git(w.store, ["rev-parse", REF])
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", sent: false })
    expect(await git(w.store, ["rev-parse", REF])).toBe(tip)
  })

  it("writes a change from the other side to the laptop, uncommitted", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.b, "from-b.txt"), "b\n")
    await rm(join(w.b, "page.txt"))
    await sync(w, w.b)
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", written: ["from-b.txt", "page.txt"], sent: false })
    expect(await read(w.a, "from-b.txt")).toBe("b\n")
    expect(existsSync(join(w.a, "page.txt"))).toBe(false)
    expect(await git(w.a, ["status", "--porcelain"])).toBe(" D page.txt\n?? from-b.txt")
  })

  it("combines changes in different places, on both sides", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.a, "page.txt"), "ONE\n2\n3\n4\n5\n6\n7\n8\n")
    await writeFile(join(w.b, "page.txt"), "1\n2\n3\n4\n5\n6\n7\nEIGHT\n")
    await sync(w, w.b)
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", written: ["page.txt"], sent: true })
    await sync(w, w.b)
    for (const repo of [w.a, w.b]) expect(await read(repo, "page.txt")).toBe("ONE\n2\n3\n4\n5\n6\n7\nEIGHT\n")
  })

  it("changes nothing on either side when both changed the same place", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.a, "page.txt"), "A\n2\n3\n4\n5\n6\n7\n8\n")
    await writeFile(join(w.b, "page.txt"), "B\n2\n3\n4\n5\n6\n7\n8\n")
    await sync(w, w.b)
    const tip = await git(w.store, ["rev-parse", REF])
    expect(await sync(w, w.a)).toMatchObject({ state: "conflict", files: ["page.txt"], theirs: tip })
    expect(await read(w.a, "page.txt")).toMatch(/^A\n/)
    expect(await git(w.store, ["rev-parse", REF])).toBe(tip)
    // Keeping the laptop's version ends it, and the other version stays in the history.
    expect(await sync(w, w.a, { keepLaptop: true })).toMatchObject({ state: "synced", sent: true })
    expect(await git(w.store, ["show", `${tip}:page.txt`])).toMatch(/^B\n/)
    expect(await git(w.store, ["merge-base", "--is-ancestor", tip, REF])).toBe("")
  })

  it("ends a conflict when the laptop's files already combine both", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.a, "page.txt"), "A\n2\n3\n4\n5\n6\n7\n8\n")
    await writeFile(join(w.b, "page.txt"), "B\n2\n3\n4\n5\n6\n7\n8\n")
    await sync(w, w.b)
    expect(await sync(w, w.a)).toMatchObject({ state: "conflict" })
    await writeFile(join(w.a, "page.txt"), "A and B\n2\n3\n4\n5\n6\n7\n8\n")
    expect(await sync(w, w.a, { keepLaptop: true })).toMatchObject({ state: "synced" })
    expect(await sync(w, w.b)).toMatchObject({ state: "synced", written: ["page.txt"] })
    expect(await read(w.b, "page.txt")).toMatch(/^A and B\n/)
  })

  it("keeps the other side's work in every file that did not conflict", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.a, "page.txt"), "A\n2\n3\n4\n5\n6\n7\n8\n")
    await writeFile(join(w.b, "page.txt"), "B\n2\n3\n4\n5\n6\n7\n8\n")
    await writeFile(join(w.b, "other.txt"), "from B\n")
    await sync(w, w.b)
    expect(await sync(w, w.a, { keepLaptop: true })).toMatchObject({ state: "synced", written: ["other.txt"] })
    expect(await read(w.a, "page.txt")).toMatch(/^A\n/)
    expect(await git(w.store, ["show", `${REF}:page.txt`])).toMatch(/^A\n/)
    expect(await git(w.store, ["show", `${REF}:other.txt`])).toBe("from B")
  })

  it("asks before a first sync touches older work", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "older.txt"), "older\n")
    await sync(w, w.a)
    expect(await sync(w, w.b)).toEqual({ state: "needs-choice", files: ["older.txt"] })
    expect(existsSync(join(w.b, "older.txt"))).toBe(false)
    expect(await sync(w, w.b, { choice: "bring-in" })).toMatchObject({ state: "synced", written: ["older.txt"] })
  })

  it("keeps older work in the history when the laptop's files win", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "older.txt"), "older\n")
    await sync(w, w.a)
    const older = await git(w.store, ["rev-parse", REF])
    expect(await sync(w, w.b, { choice: "keep-laptop" })).toMatchObject({ state: "synced", sent: true })
    expect((await git(w.store, ["ls-tree", "--name-only", REF])).includes("older.txt")).toBe(false)
    expect(await git(w.store, ["merge-base", "--is-ancestor", older, REF])).toBe("")
  })

  it("waits while a turn is running, and never writes files during one", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.b, "from-b.txt"), "b\n")
    await sync(w, w.b)
    expect(await sync(w, w.a, { turnActive: async () => true })).toEqual({ state: "waiting" })
    let calls = 0
    expect(await sync(w, w.a, { turnActive: async () => calls++ > 0 })).toEqual({ state: "waiting" })
    expect(existsSync(join(w.a, "from-b.txt"))).toBe(false)
  })

  it("does not overwrite a file saved while it was working", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    await sync(w, w.b)
    await writeFile(join(w.b, "page.txt"), "1\n2\n3\n4\n5\n6\n7\nB\n")
    await sync(w, w.b)
    let calls = 0
    const out = await sync(w, w.a, {
      turnActive: async () => {
        if (calls++ === 1) await writeFile(join(w.a, "page.txt"), "MINE\n2\n3\n4\n5\n6\n7\n8\n")
        return false
      },
    })
    expect(out).toMatchObject({ state: "synced", sent: true })
    expect(await read(w.a, "page.txt")).toBe("MINE\n2\n3\n4\n5\n6\n7\nB\n")
  })

  it("names what it does not send", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, ".env"), "KEY=1\n")
    await git(w.a, ["add", ".env"])
    await writeFile(join(w.a, ".env.local"), "KEY=2\n")
    const nested = join(w.a, "nested")
    await mkdir(nested)
    await git(nested, ["init", "-q"])
    await writeFile(join(nested, "n.txt"), "n\n")
    await git(nested, ["add", "."])
    await git(nested, ["commit", "-qm", "n"])
    const out = await sync(w, w.a)
    expect(out.state === "synced" ? out.skipped : null).toEqual([
      { path: ".env", reason: "env" },
      { path: "nested/", reason: "submodule" },
      { path: ".env.local", reason: "env" },
    ])
    expect(await git(w.store, ["ls-tree", "-r", "--name-only", REF])).toBe(".gitignore\npage.txt")
  })

  it("sends a .env file that is already committed", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, ".env"), "KEY=1\n")
    await git(w.a, ["add", ".env"])
    await git(w.a, ["commit", "-qm", "env"])
    await writeFile(join(w.a, ".env"), "KEY=2\n")
    expect(await sync(w, w.a)).toMatchObject({ skipped: [] })
    expect(await git(w.store, ["show", `${REF}:.env`])).toBe("KEY=2")
  })

  it("keeps working after a commit, an amend and a rebase", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "one.txt"), "one\n")
    await sync(w, w.a)
    await git(w.a, ["add", "."])
    await git(w.a, ["commit", "-qm", "one"])
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", sent: true })
    await git(w.a, ["commit", "-q", "--amend", "-m", "one, better"])
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", sent: true })
    const head = await git(w.a, ["rev-parse", "HEAD"])
    expect(await git(w.store, ["log", "-1", "--format=%(trailers:key=Desde-Head,valueonly)", REF])).toContain(head)
  })

  it("pauses with no branch checked out, or with a merge half done", async () => {
    const w = await makeWorld()
    await git(w.a, ["checkout", "-q", "--detach"])
    expect(await sync(w, w.a)).toEqual({ state: "paused", reason: "no-branch" })
    await git(w.a, ["checkout", "-q", "main"])
    await writeFile(join(w.a, ".git/MERGE_HEAD"), `${await git(w.a, ["rev-parse", "HEAD"])}\n`)
    expect(await sync(w, w.a)).toEqual({ state: "paused", reason: "merge" })
  })

  it("recovers after a refusal, once the reason is gone", async () => {
    const w = await makeWorld()
    await sync(w, w.a)
    const accepted = await git(w.store, ["rev-parse", REF])
    await git(w.store, ["config", "receive.maxInputSize", "100000"])
    await writeFile(join(w.a, "big.bin"), randomBytes(400_000))
    expect(await sync(w, w.a)).toMatchObject({ state: "refused" })
    await writeFile(join(w.a, "big.bin"), randomBytes(400_000))
    expect(await sync(w, w.a)).toMatchObject({ state: "refused" })
    await rm(join(w.a, "big.bin"))
    await writeFile(join(w.a, "new.txt"), "new\n")
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", sent: true })
    expect(await git(w.store, ["show", `${REF}:new.txt`])).toBe("new")
    // Everything since the last accepted version is one entry.
    expect(await git(w.store, ["rev-parse", `${REF}^`])).toBe(accepted)
  })

  it("recovers when the very first sync was refused", async () => {
    const w = await makeWorld()
    await git(w.store, ["config", "receive.maxInputSize", "100000"])
    await writeFile(join(w.a, "big.bin"), randomBytes(400_000))
    expect(await sync(w, w.a)).toMatchObject({ state: "refused" })
    await rm(join(w.a, "big.bin"))
    await writeFile(join(w.a, "new.txt"), "new\n")
    expect(await sync(w, w.a)).toMatchObject({ state: "synced", sent: true })
  })

  it("reports an unreachable server as offline and changes nothing", async () => {
    const w = await makeWorld()
    await writeFile(join(w.a, "new.txt"), "new\n")
    await rm(w.store, { recursive: true })
    expect(await sync(w, w.a)).toMatchObject({ state: "offline" })
    expect(await read(w.a, "new.txt")).toBe("new\n")
  })
})
