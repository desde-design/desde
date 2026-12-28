import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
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
