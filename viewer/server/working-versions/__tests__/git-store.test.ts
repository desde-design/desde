import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { git } from "../../../../src/sync/git"
import { takeSnapshot } from "../../../../src/sync/snapshot"
import { createGitStore, type GitStore } from "../git-store"
import { liveRef, newVersionId, versionIdFromLabel, versionLabel } from "../version-id"
import { mintVersionKey, readVersionKey, VERSION_KEY_TTL_MS } from "../version-key"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}

describe("the git store", () => {
  let store: GitStore
  let github: string
  let laptop: string
  const id = newVersionId()
  const ref = liveRef("u1", id)
  const refresh = () => store.refresh("p1", { url: github, authHeader: "Authorization: none" })
  const push = async () => {
    const snapshot = await takeSnapshot(laptop, id, "claude")
    await git(laptop, ["push", "-q", store.dirFor("p1"), `${snapshot.commit}:${ref}`], { env: { DESDE_WRITE_REF: ref } })
  }

  beforeEach(async () => {
    const root = await mkdtemp(join(tmpdir(), "desde-store-"))
    github = join(root, "github.git")
    laptop = join(root, "laptop")
    await git(root, ["init", "-q", "--bare", "-b", "main", github])
    await git(root, ["init", "-q", "-b", "main", laptop])
    await writeFile(join(laptop, "a.txt"), "a\n")
    await git(laptop, ["add", "."])
    await git(laptop, ["commit", "-qm", "first"])
    await git(laptop, ["push", "-q", github, "main"])
    store = createGitStore(join(root, "git"))
    await store.ensure("p1")
    await refresh()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it("counts files that are not committed and commits that are not on GitHub", async () => {
    await git(laptop, ["switch", "-qc", "feature-x"])
    await writeFile(join(laptop, "b.txt"), "b\n")
    await git(laptop, ["add", "."])
    await git(laptop, ["commit", "-qm", "second"])
    await writeFile(join(laptop, "c.txt"), "c\n")
    await writeFile(join(laptop, "d.txt"), "d\n")
    await push()
    expect(await store.facts("p1", ref, "main")).toMatchObject({ uncommittedFiles: 2, unpushedCommits: 1 })
  })

  it("works where git only opens a bare repo that is named", async () => {
    await git(laptop, ["switch", "-qc", "feature-x"])
    await writeFile(join(laptop, "a.txt"), "b\n")
    await push()
    // Some people and companies set this for safety, and so does the terminal in the Claude app.
    vi.stubEnv("GIT_CONFIG_PARAMETERS", "'safe.bareRepository=explicit'")
    await store.ensure("p2")
    await refresh()
    expect((await store.branches("p1")).map((b) => b.branch)).toEqual(["main"])
    const facts = await store.facts("p1", ref, "main")
    expect(facts).toMatchObject({ uncommittedFiles: 1, unpushedCommits: 0 })
    const [entry] = await store.entries("p1", ref, null)
    expect(entry).toMatchObject({ files: ["a.txt"] })
    expect(await store.isIn("p1", ref, facts!.head)).toBe(false)
    expect(await store.behind("p1", ref, "main")).toBe(0)
    const { base, commit, files } = entry!
    expect((await store.lines("p1", { base, commit, files })).files).toHaveLength(1)
  })

  it("counts commits a teammate pushed", async () => {
    await push()
    expect(await store.behind("p1", ref, "main")).toBe(0)
    await git(laptop, ["commit", "-q", "--allow-empty", "-m", "by a teammate"])
    await git(laptop, ["push", "-q", github, "main"])
    await refresh()
    expect(await store.behind("p1", ref, "main")).toBe(1)
    expect(await store.behind("p1", ref, "no-such-branch")).toBe(0)
  })

  it("lists GitHub's branches as of the last fetch, without the ones that are gone", async () => {
    await git(laptop, ["push", "-q", github, "HEAD:refs/heads/feature/x"])
    await refresh()
    const main = await git(github, ["rev-parse", "main"])
    expect(await store.branches("p1")).toEqual([
      { branch: "feature/x", sha: await git(laptop, ["rev-parse", "HEAD"]) },
      { branch: "main", sha: main },
    ])
    await git(github, ["update-ref", "-d", "refs/heads/feature/x"])
    await refresh()
    expect((await store.branches("p1")).map((b) => b.branch)).toEqual(["main"])
  })

  it("does not call a squash-merged branch unpushed again", async () => {
    await git(laptop, ["switch", "-qc", "feature-x"])
    await writeFile(join(laptop, "b.txt"), "b\n")
    await git(laptop, ["add", "."])
    await git(laptop, ["commit", "-qm", "second"])
    await push()
    await git(laptop, ["push", "-q", github, "feature-x"])
    await refresh()
    expect(await store.facts("p1", ref, "main")).toMatchObject({ uncommittedFiles: 0, unpushedCommits: 0 })
    await git(github, ["update-ref", "-d", "refs/heads/feature-x"])
    await refresh()
    expect(await store.facts("p1", ref, "main")).toMatchObject({ unpushedCommits: 0 })
  })

  it("no longer counts a file once GitHub's branch has the same one, before the next sync", async () => {
    await writeFile(join(laptop, "b.txt"), "b\n")
    await writeFile(join(laptop, "c.txt"), "c\n")
    await push()
    expect(await store.facts("p1", ref, "main")).toMatchObject({ uncommittedFiles: 2 })
    await git(laptop, ["add", "b.txt"])
    await git(laptop, ["commit", "-qm", "second"])
    await git(laptop, ["push", "-q", github, "main"])
    await refresh()
    expect(await store.facts("p1", ref, "main")).toMatchObject({ uncommittedFiles: 1, unpushedCommits: 0 })
    expect(await store.facts("p1", ref, "feature-x")).toMatchObject({ uncommittedFiles: 2 })
  })

  it("lists new entries with their files, oldest first", async () => {
    await writeFile(join(laptop, "b.txt"), "b\n")
    await push()
    const first = await store.entries("p1", ref, null)
    expect(first).toMatchObject([{ kind: "claude", files: ["b.txt"] }])
    await writeFile(join(laptop, "c.txt"), "c\n")
    await takeSnapshot(laptop, id, "hand")
    await writeFile(join(laptop, "d.txt"), "d\n")
    await takeSnapshot(laptop, id, "hand-or-claude")
    await writeFile(join(laptop, "e.txt"), "e\n")
    await push()
    expect(await store.entries("p1", ref, first[0]!.commit)).toMatchObject([
      { kind: "hand", files: ["c.txt"] },
      { kind: "hand-or-claude", files: ["d.txt"] },
      { kind: "claude", files: ["e.txt"] },
    ])
  })

  describe("what an entry says and shows", () => {
    /** One entry with `write`'s changes, on the server. */
    const entry = async (write: () => Promise<unknown>, words = { said: null as string | null, stopped: false }) => {
      const since = (await store.facts("p1", ref, "main"))?.commit ?? null
      await write()
      await takeSnapshot(laptop, id, "claude", words)
      await push()
      return (await store.entries("p1", ref, since)).at(-1)!
    }
    const file = (name: string, text: string | Buffer) => writeFile(join(laptop, name), text)

    it("has Claude's sentence, and whether the turn was stopped", async () => {
      const said = 'Größer: the "b" button, 100% wide.'
      expect(await entry(() => file("b.txt", "b\n"), { said, stopped: false })).toMatchObject({ said, isStopped: false })
      expect(await entry(() => file("b.txt", "c\n"), { said: null, stopped: true })).toMatchObject({ said: null, isStopped: true })
    })

    it("trusts no sentence that comes with a push", async () => {
      const write = async (trailer: string) => {
        await push()
        const parent = (await store.facts("p1", ref, "main"))!.commit
        const tree = await git(laptop, ["rev-parse", "HEAD^{tree}"])
        const commit = await git(laptop, ["commit-tree", tree, "-p", parent, "-m", `x\n\nDesde-Entry: claude\nDesde-Said: ${trailer}`])
        await git(laptop, ["push", "-q", store.dirFor("p1"), `${commit}:${ref}`], { env: { DESDE_WRITE_REF: ref } })
        await git(laptop, ["update-ref", `refs/desde/local/${id}`, commit])
        return (await store.entries("p1", ref, parent))[0]!.said
      }
      await file("b.txt", "b\n")
      expect(await write("%E0%A4%A")).toBeNull()
      expect(await write(encodeURIComponent("one\ntwo\u202e\u0007three"))).not.toMatch(/[\n\u202e\u0007]/)
      expect((await write("a".repeat(5000)))!.length).toBeLessThanOrEqual(200)
    })

    it("shows the lines that changed, and what happened to each file", async () => {
      await entry(() => file("b.txt", "1\n2\n3\n4\n5\n6\n7\n8\n"))
      const found = await entry(async () => {
        await file("b.txt", "1\n2\n3\n4\nfive\n6\n7\n8\n")
        await file("new [1].txt", "--- a\n+++ b\n@@ -1 +1 @@")
        await rm(join(laptop, "a.txt"))
      })
      expect(await store.lines("p1", found)).toEqual({
        moreFiles: 0,
        files: [
          { path: "a.txt", change: "deleted", hidden: null, places: [{ line: 0, lines: [{ kind: "removed", text: "a" }] }] },
          {
            ...{ path: "b.txt", change: "changed", hidden: null },
            places: [
              {
                line: 3,
                lines: [
                  { kind: "same", text: "3" },
                  { kind: "same", text: "4" },
                  { kind: "removed", text: "5" },
                  { kind: "added", text: "five" },
                  { kind: "same", text: "6" },
                  { kind: "same", text: "7" },
                ],
              },
            ],
          },
          {
            ...{ path: "new [1].txt", change: "added", hidden: null },
            places: [{ line: 1, lines: ["--- a", "+++ b", "@@ -1 +1 @@"].map((text) => ({ kind: "added", text })) }],
          },
        ],
      })
    })

    it("counts the lines from the entry's own start, also when it has several commits", async () => {
      const first = await entry(() => file("b.txt", "one\n"))
      const last = await entry(() => file("b.txt", "two\n"))
      const { files } = await store.lines("p1", { ...last, base: first.base })
      expect(files).toMatchObject([{ path: "b.txt", change: "added", places: [{ lines: [{ kind: "added", text: "two" }] }] }])
      expect(await store.lines("p1", { ...last, base: null })).toEqual(await store.lines("p1", last))
    })

    it("shows only the entry's own files", async () => {
      const found = await entry(async () => {
        await file("b.txt", "b\n")
        await file("c.txt", "c\n")
      })
      expect((await store.lines("p1", { ...found, files: ["c.txt", "gone.txt"] })).files.map((f) => f.path)).toEqual(["c.txt"])
    })

    it("has a limit on everything", async () => {
      const found = await entry(async () => {
        await file("big.txt", "x\n".repeat(300_000))
        await file("long.txt", `${"y".repeat(5000)}\n`)
        await file("many.txt", "z\n".repeat(1000))
        await file("picture.png", Buffer.from([0x89, 0x50, 0, 0, 1, 2]))
      })
      const [big, long, many, picture] = (await store.lines("p1", found)).files
      expect(big).toMatchObject({ path: "big.txt", hidden: "too-large", places: [] })
      expect(long!.places[0]!.lines[0]!.text).toHaveLength(500)
      expect(many).toMatchObject({ hidden: "cut" })
      expect(many!.places[0]!.lines).toHaveLength(400)
      expect(picture).toMatchObject({ hidden: "binary", places: [] })
      const wordy = await entry(async () => {
        for (let i = 0; i < 8; i++) await file(`w${i}.txt`, `${i}\n`.repeat(300))
      })
      const counts = (await store.lines("p1", wordy)).files.map((f) => f.places.flatMap((p) => p.lines).length)
      expect(counts).toEqual([300, 300, 300, 300, 300, 300, 200, 0])
      const lots = await entry(async () => {
        for (let i = 0; i < 60; i++) await file(`f${i}.txt`, `${i}\n`)
      })
      const got = await store.lines("p1", lots)
      expect([got.files.length, got.moreFiles]).toEqual([50, 10])
    })
  })

  it("lists no entry that changed no file, as after connecting or after a commit", async () => {
    await push()
    expect(await store.facts("p1", ref, "main")).not.toBeNull()
    expect(await store.entries("p1", ref, null)).toEqual([])
    await writeFile(join(laptop, "b.txt"), "b\n")
    await push()
    await git(laptop, ["add", "."])
    await git(laptop, ["commit", "-qm", "second"])
    await push()
    expect(await store.entries("p1", ref, null)).toMatchObject([{ files: ["b.txt"] }])
  })

  it("has no facts before the first sync", async () => {
    expect(await store.facts("p1", ref, "main")).toBeNull()
  })
})

describe("version ids and keys", () => {
  it("round-trips a host label and refuses a project address", () => {
    expect(versionIdFromLabel(versionLabel(id()))).not.toBeNull()
    for (const label of ["wv-short", "acme", "wv-ABCDEFGHIJKLMNOP", "xwv-aaaaaaaaaaaaaaaa"]) {
      expect(versionIdFromLabel(label)).toBeNull()
    }
  })

  it("names the person, and only for that version, until it expires", () => {
    const now = 1_800_000_000_000
    const versionId = id()
    const key = mintVersionKey({ secret: "s", versionId, userId: "u1", now })
    expect(readVersionKey({ secret: "s", versionId, key, now })).toEqual({ userId: "u1", expired: false })
    expect(readVersionKey({ secret: "s", versionId: id(), key, now })).toBeNull()
    expect(readVersionKey({ secret: "other", versionId, key, now })).toBeNull()
    expect(readVersionKey({ secret: "s", versionId, key: key.replace(".u1.", ".u2."), now })).toBeNull()
    expect(readVersionKey({ secret: "s", versionId, key, now: now + VERSION_KEY_TTL_MS + 1000 })).toEqual({ userId: "u1", expired: true })
  })

  function id(): string {
    return newVersionId()
  }
})
