import { mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, describe, expect, it } from "vitest"
import { git } from "../../../../src/sync/git"
import { commitTree, localRef, takeSnapshot, type TurnWords } from "../../../../src/sync/snapshot"
import { testGithubRuntime } from "../../__tests__/test-github-runtime"
import { upsertTestUser } from "../../__tests__/user-fixtures"
import { InMemoryStorage } from "../../shared/storage/in-memory-storage"
import { SqliteStorage } from "../../shared/storage/sqlite-storage"
import type { StorageAdapter, User, WorkingVersion } from "../../shared/storage/types"
import { createGitStore, type GitStore } from "../git-store"
import type { RunnerLauncher } from "../runner-launcher"
import { createWorkingVersions, type WorkingVersions } from "../service"
import { liveRef } from "../version-id"

for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}

const ONE = "11111111-1111-4111-8111-111111111111"
const TWO = "22222222-2222-4222-8222-222222222222"
const launcher = {
  touch: () => undefined,
  setPageOpen: () => undefined,
  filesChanged: async () => undefined,
  status: () => ({ state: "stopped" }),
  subscribe: () => () => undefined,
} as unknown as RunnerLauncher

describe.each([
  ["in memory", async (): Promise<StorageAdapter> => new InMemoryStorage()],
  ["in SQLite", async (): Promise<StorageAdapter> => new SqliteStorage(join(await mkdtemp(join(tmpdir(), "desde-db-")), "viewer.db"))],
])("one turn is one entry in History, %s", (_name, makeStorage) => {
  let store: GitStore
  let versions: WorkingVersions
  let user: User
  let version: WorkingVersion
  let laptop: string

  beforeEach(async () => {
    const storage = await makeStorage()
    const root = await mkdtemp(join(tmpdir(), "desde-turns-"))
    store = createGitStore(join(root, "git"))
    versions = createWorkingVersions({ storage, store, launcher, github: testGithubRuntime({}) })
    user = await upsertTestUser(storage, { provider: "github", providerUserId: "mo", email: "mo@example.com", displayName: "Mo", avatarUrl: "", role: "editor" })
    const made = await storage.createProject({ slug: "demo", name: "Demo", access: "all-members" })
    const project = await storage.setProjectRepoConfig(made.id, {
      ...{ owner: "acme", name: "demo", installationId: 1, defaultBranch: "main", branch: "main" },
      ...{ installCommand: "npm ci", buildCommand: "", outputDir: "" },
    })
    version = await versions.findOrCreate(user, project, "feature-x")
    laptop = join(root, "laptop")
    await git(root, ["init", "-q", "-b", "feature-x", laptop])
    for (const name of ["a.txt", "b.txt"]) await write(name, "one\n")
    await git(laptop, ["add", "."])
    await git(laptop, ["commit", "-qm", "one"])
  })

  const write = (name: string, text: string) => writeFile(join(laptop, name), text)
  /** Saves the files as they are now, the way a sync does. */
  const save = (turn: Partial<TurnWords> | null, kind: "claude" | "hand" = "claude", at = version) =>
    takeSnapshot(laptop, at.id, kind, turn && { said: null, stopped: false, ...turn })
  const push = async (at = version) => {
    const ref = liveRef(user.id, at.id)
    await git(laptop, ["push", "-q", store.dirFor(at.projectId), `${localRef(at.id)}:${ref}`], { env: { DESDE_WRITE_REF: ref } })
    await versions.onPushed(at.id)
  }
  const sync = async (turn: Partial<TurnWords> | null, kind: "claude" | "hand" = "claude", at = version) => {
    await save(turn, kind, at)
    await push(at)
  }
  const history = async (branch = "feature-x") => (await versions.history(user, version.projectId, branch, 100))?.entries ?? []
  const mark = () => versions.historyMark(user, version.projectId, "feature-x")
  const linesOf = async (id: string) => {
    const found = await versions.changedLines(version, id)
    return found?.files.map(({ path, places }) => `${path}: ${places.flatMap((p) => p.lines.map((l) => `${l.kind} ${l.text}`)).join(", ")}`)
  }

  it("puts a check, a fix and the end of the turn together", async () => {
    await write("a.txt", "wrong\n")
    await sync({ turn: ONE })
    const [checked] = await history()
    expect(checked).toMatchObject({ id: ONE, kind: "claude", said: null, files: ["a.txt"] })
    await write("a.txt", "right\n")
    await write("b.txt", "two\n")
    await sync({ turn: ONE })
    await sync({ turn: ONE, said: "Both are right." })
    const all = await history()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ id: ONE, said: "Both are right.", files: ["a.txt", "b.txt"], baseSha: checked!.baseSha })
    expect(all[0]!.commitSha).toBe(await git(laptop, ["rev-parse", localRef(version.id)]))
    expect(all[0]!.createdAt).toBe(await git(laptop, ["log", "-1", "--format=%cI", localRef(version.id)]))
    expect(await linesOf(ONE)).toEqual(["a.txt: removed one, added right", "b.txt: removed one, added two"])
  })

  it("does the same when they arrive in one push, after being offline", async () => {
    await write("a.txt", "wrong\n")
    await save({ turn: ONE })
    await write("a.txt", "right\n")
    await save({ turn: ONE, said: "It is right." })
    await write("b.txt", "by hand\n")
    await save(null, "hand")
    await write("b.txt", "two\n")
    await save({ turn: TWO, said: "The next turn." })
    await push()
    expect(await history()).toMatchObject([
      { id: TWO, said: "The next turn.", files: ["b.txt"] },
      { kind: "hand", files: ["b.txt"] },
      { id: ONE, said: "It is right.", files: ["a.txt"] },
    ])
  })

  it("leaves out a file that was changed and changed back", async () => {
    await write("a.txt", "two\n")
    await write("b.txt", "two\n")
    await sync({ turn: ONE })
    await write("a.txt", "one\n")
    await sync({ turn: ONE, said: "Only b." })
    expect(await history()).toMatchObject([{ id: ONE, files: ["b.txt"] }])
    expect(await linesOf(ONE)).toEqual(["b.txt: removed one, added two"])
  })

  it("has no entry for a turn that took everything back, also when it says something at the end", async () => {
    await write("b.txt", "by hand\n")
    await sync(null, "hand")
    await write("a.txt", "two\n")
    await sync({ turn: ONE })
    expect(await history()).toHaveLength(2)
    const before = await mark()
    await write("a.txt", "one\n")
    await sync({ turn: ONE })
    expect(await history()).toMatchObject([{ files: ["b.txt"] }])
    expect(await mark()).not.toBe(before)
    await sync({ turn: ONE, said: "I took it back." })
    expect(await history()).toMatchObject([{ files: ["b.txt"] }])
    // A change after that is this turn's again.
    await write("a.txt", "three\n")
    await sync({ turn: ONE, said: "Now it is three." })
    expect(await history()).toMatchObject([{ id: ONE, said: "Now it is three.", files: ["a.txt"] }, { files: ["b.txt"] }])
  })

  it("tells an open list that only the sentence is new, or that the turn was stopped", async () => {
    await write("a.txt", "two\n")
    await sync({ turn: ONE })
    const before = await mark()
    await sync({ turn: ONE, stopped: true })
    expect(await mark()).not.toBe(before)
    expect(await history()).toMatchObject([{ id: ONE, said: null, isStopped: true, files: ["a.txt"] }])
  })

  it("keeps another computer's work out of the turn", async () => {
    await write("a.txt", "two\n")
    const mine = await save({ turn: ONE })
    // Combined: this turn's file, and `b.txt` from another computer.
    await write("b.txt", "theirs\n")
    await git(laptop, ["add", "."])
    const tree = await git(laptop, ["write-tree"])
    const head = await git(laptop, ["rev-parse", "HEAD"])
    const combined = await commitTree(laptop, tree, [mine.commit], "combined", head)
    await git(laptop, ["update-ref", localRef(version.id), combined])
    await push()
    await write("a.txt", "three\n")
    await sync({ turn: ONE, said: "It is three." })
    const all = await history()
    expect(all).toMatchObject([
      { id: ONE, files: ["a.txt"], said: "It is three." },
      { kind: "combined", files: ["b.txt"] },
    ])
    expect(await linesOf(ONE)).toEqual(["a.txt: removed one, added three"])
  })

  it("stores work from an older plugin as before, one entry for each sync", async () => {
    await write("a.txt", "two\n")
    await sync({ said: "First." })
    await write("a.txt", "three\n")
    await sync({ said: "Second." })
    const all = await history()
    expect(all.map((entry) => entry.said)).toEqual(["Second.", "First."])
    expect(all.map((entry) => entry.id)).toEqual(all.map((entry) => entry.commitSha))
  })

  it("trusts no turn that isn't written the way the plugin writes one", async () => {
    await write("a.txt", "two\n")
    await sync({ turn: "x" })
    await write("a.txt", "three\n")
    await sync({ turn: "x" })
    expect(await history()).toHaveLength(2)
  })

  it("changes nothing in another version that has the same turn", async () => {
    await write("a.txt", "two\n")
    await sync({ turn: ONE, said: "On feature-x." })
    const project = (await versions.readableProject(user, version.projectId))!
    const other = await versions.findOrCreate(user, project, "other")
    await write("a.txt", "three\n")
    await sync({ turn: ONE, said: "On other." }, "claude", other)
    expect(await history()).toMatchObject([{ said: "On feature-x." }])
    expect(await history("other")).toMatchObject([{ id: ONE, said: "On other." }])
  })

  it("gives the same history when two pushes are looked at together", async () => {
    await write("a.txt", "two\n")
    await save({ turn: ONE })
    const first = push()
    await first
    await write("b.txt", "two\n")
    await save({ turn: ONE, said: "Both." })
    const ref = liveRef(user.id, version.id)
    await git(laptop, ["push", "-q", store.dirFor(version.projectId), `${localRef(version.id)}:${ref}`], { env: { DESDE_WRITE_REF: ref } })
    await Promise.all([versions.onPushed(version.id), versions.onPushed(version.id)])
    expect(await history()).toMatchObject([{ id: ONE, said: "Both.", files: ["a.txt", "b.txt"] }])
  })
})
