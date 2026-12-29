import { mkdtempSync } from "node:fs"
import { mkdtemp, realpath, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { git } from "../git"
import { syncOnce, type SyncOptions, type SyncOutcome } from "../sync"

process.env.GIT_CONFIG_GLOBAL = "/dev/null"
// The token and the turns are kept in the user's own folder. No test may write to the real one.
process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "desde-config-"))
for (const who of ["AUTHOR", "COMMITTER"]) {
  process.env[`GIT_${who}_NAME`] = "Test"
  process.env[`GIT_${who}_EMAIL`] = "test@example.com"
}

export interface World {
  store: string
  a: string
  b: string
}

/** One git store on the server and two local computers on the same branch, `main`, with one commit. */
export async function makeWorld(): Promise<World> {
  const root = await mkdtemp(join(tmpdir(), "desde-sync-"))
  const store = join(root, "store.git")
  const a = join(root, "a")
  const b = join(root, "b")
  await git(root, ["init", "-q", "--bare", store])
  await git(root, ["init", "-q", "-b", "main", a])
  await writeFile(join(a, "page.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n")
  await writeFile(join(a, ".gitignore"), "node_modules\n.env.local\n")
  await git(a, ["add", "."])
  await git(a, ["commit", "-qm", "first"])
  await git(root, ["clone", "-q", a, b])
  return { store, a, b }
}

export function sync(world: World, repo: string, over: Partial<SyncOptions> = {}): Promise<SyncOutcome> {
  return syncOnce({
    repo,
    kind: "claude",
    target: { draftId: "v1", gitUrl: world.store, ref: "refs/desde/live/u1/v1", authHeader: null },
    turnActive: async () => false,
    ...over,
  })
}

/** A repo with one commit on `main`. The path is the one git reports. */
export async function makeRepo(): Promise<string> {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "desde-local-")))
  await git(repo, ["init", "-q", "-b", "main"])
  await writeFile(join(repo, "a.txt"), "one")
  await git(repo, ["add", "."])
  await git(repo, ["commit", "-qm", "one"])
  return repo
}
