import type { IncomingMessage } from "node:http"
import { canReadProject, loadProjectReadPolicy, makeProjectMembership } from "../auth/authorize"
import { verifyMachineToken } from "../auth/machine-token"
import type { GitGrant, GitStep } from "../git-store/git-http"
import type { GithubRuntime } from "../github-runtime"
import { createKeyedLock } from "../keyed-lock"
import type { RunnerStatus } from "../../runner/updater"
import type { ProcessStatus } from "../serve/prototype-processes"
import type { Project, StorageAdapter, User, WorkingVersion, WorkingVersionProblem } from "../storage/types"
import type { GitStore } from "./git-store"
import type { RunnerLauncher, RunnerSpec } from "./runner-launcher"
import { liveRef, newVersionId } from "./version-id"

export interface WorkingVersionView {
  id: string
  branch: string
  owner: { id: string; name: string }
  uncommittedFiles: number
  unpushedCommits: number
  /** Commits on GitHub's branch that this version does not have. */
  commitsToPull: number
  updatedAt: string
  problem: WorkingVersionProblem | null
  process: ProcessStatus
  waitingForMemory: boolean
  /** Set when the newest packages could not be installed. */
  installFailed: { showing: string } | null
}

export interface TakenBy {
  /** Who has the branch. */
  name: string
  branch: string
  since: string
}

/** Somebody else has unfinished work on the branch. One person at a time does (D8). */
export class BranchTakenError extends Error {
  constructor(readonly takenBy: TakenBy) {
    super(`${takenBy.name} has unfinished work on ${takenBy.branch}`)
  }
}

export interface WorkingVersions {
  /**
   * The person's version for a branch. An older one with the same branch name is
   * used again. Throws `BranchTakenError` when somebody else has the branch.
   */
  findOrCreate(user: User, project: Project, branch: string): Promise<WorkingVersion>
  /** The version, when this person owns it and may still sync it. */
  own(user: User, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  /** The project, when this signed-in person may open it. */
  readableProject(user: User | null, projectId: string): Promise<Project | null>
  /** The version, when this signed-in person may open it. */
  readable(user: User | null, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  /** The version, for a page on the owner's own machine, where the address itself is the access. */
  local(versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  /** Throws `BranchTakenError` when somebody else has the version's branch. */
  assertFree(user: User, version: WorkingVersion, project: Project): Promise<void>
  /** A grant to `push` gives the person the branch. `onPushed` has to follow it. */
  authorizeGit(req: IncomingMessage, versionId: string, step: GitStep): Promise<GitGrant | null>
  onPushed(versionId: string): Promise<void>
  /** Throws `BranchTakenError` when somebody else has the branch with that name. */
  rename(user: User, version: WorkingVersion, project: Project, branch: string): Promise<void>
  report(versionId: string, problem: WorkingVersionProblem | null): Promise<void>
  /** Versions with changes that are not on GitHub yet, most recently changed first. */
  list(projectId: string): Promise<WorkingVersionView[]>
  view(version: WorkingVersion): Promise<WorkingVersionView>
  /** Starts it when it isn't running, and brings it up to date. */
  start(version: WorkingVersion, project: Project): Promise<void>
  /** Fetches GitHub's branches and counts again. At most once a minute per project unless forced. */
  refresh(project: Project, force?: boolean): Promise<void>
  subscribe(projectId: string, listener: () => void): () => void
  /**
   * Stops the project's programs, deletes its rows, then its git history. In
   * that order, so a failed delete loses nothing.
   */
  removeProject(projectId: string, deleteRows: () => Promise<void>): Promise<void>
}

const REFRESH_EVERY_MS = 60_000
/** A push that takes longer counts as unfinished work. */
const WAIT_FOR_PUSH_MS = 10_000

export function maySync(user: User): boolean {
  return user.status === "active" && (user.role === "admin" || user.role === "editor")
}

export function bearerOf(req: Pick<IncomingMessage, "headers">): string | null {
  return /^bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null
}

export function createWorkingVersions(deps: {
  storage: StorageAdapter
  store: GitStore
  launcher: RunnerLauncher
  github: Pick<GithubRuntime, "appClient" | "config">
  now?: () => number
}): WorkingVersions {
  const { storage, store, launcher } = deps
  const now = deps.now ?? Date.now
  const lock = createKeyedLock()
  const listeners = new Map<string, Set<() => void>>()
  const refreshedAt = new Map<string, number>()
  const installFailed = new Map<string, { showing: string }>()
  const watched = new Set<string>()
  const changed = (projectId: string): void => {
    for (const listener of listeners.get(projectId) ?? []) listener()
  }

  const canRead = async (user: User | null, project: Project): Promise<boolean> =>
    user !== null &&
    user.status === "active" &&
    canReadProject({ user, isAdmin: false }, project, makeProjectMembership(storage), await loadProjectReadPolicy(storage))

  const withProject = async (versionId: string): Promise<{ version: WorkingVersion; project: Project } | null> => {
    const version = await storage.getWorkingVersion(versionId)
    const project = version ? await storage.getProject(version.projectId) : null
    return version && project ? { version, project } : null
  }

  const maySyncProject = async (user: User | null, project: Project): Promise<boolean> =>
    user !== null && maySync(user) && (await canRead(user, project))

  /** Everything that counts work or decides who has a branch runs in here, one at a time for each project. */
  const holding = <T>(projectId: string, work: () => Promise<T>): Promise<T> => lock.run(`holder:${projectId}`, work)

  /** Versions that a push is arriving for. What it brings is not counted yet. */
  const pushes = new Map<string, { open: number; ended: Promise<void>; end: () => void }>()
  const beginPush = (versionId: string): void => {
    const known = pushes.get(versionId)
    if (known) {
      known.open += 1
      return
    }
    let end = (): void => undefined
    const ended = new Promise<void>((done) => (end = done))
    pushes.set(versionId, { open: 1, ended, end })
  }
  const endPush = (versionId: string): void => {
    const push = pushes.get(versionId)
    if (!push || --push.open > 0) return
    pushes.delete(versionId)
    push.end()
  }

  const recount = async (version: WorkingVersion): Promise<WorkingVersion> => {
    const facts = await store.facts(version.projectId, liveRef(version.userId, version.id), version.branch)
    if (!facts) return version
    const { uncommittedFiles, unpushedCommits } = facts
    return storage.updateWorkingVersion(version.id, { uncommittedFiles, unpushedCommits })
  }
  const isUnfinished = (version: WorkingVersion): boolean => version.uncommittedFiles > 0 || version.unpushedCommits > 0

  /** Works out who has the branch, and saves it. Call it inside `holding`. */
  const settle = async (project: Project, branch: string): Promise<WorkingVersion | null> => {
    const versions: WorkingVersion[] = []
    for (const version of await storage.listWorkingVersions(project.id)) {
      if (version.branch !== branch) continue
      // Taken for a push that nobody counted: the server may have stopped in between.
      const uncounted = version.heldSince !== null && !isUnfinished(version) && !pushes.has(version.id)
      versions.push(uncounted ? await recount(version) : version)
    }
    const unfinished: WorkingVersion[] = []
    for (const version of versions) {
      if (!isUnfinished(version) && !pushes.has(version.id)) continue
      // A person who may no longer sync could never free the branch, so they don't have it.
      if (await maySyncProject(await storage.getUser(version.userId), project)) unfinished.push(version)
    }
    const first = unfinished.find((version) => version.heldSince !== null) ?? unfinished[0]
    let holder: WorkingVersion | null = null
    for (const version of versions) {
      const heldSince = version === first ? (version.heldSince ?? version.updatedAt) : null
      const saved = heldSince === version.heldSince ? version : await storage.updateWorkingVersion(version.id, { heldSince })
      if (version === first) holder = saved
    }
    return holder
  }

  /** Runs `work` while nobody else has the branch, or throws `BranchTakenError`. */
  const withBranch = async <T>(
    user: User,
    project: Project,
    branch: string,
    work: (holder: WorkingVersion | null) => Promise<T>,
  ): Promise<T> => {
    for (let waited = false; ; waited = true) {
      const got = await holding(project.id, async () => {
        const holder = await settle(project, branch)
        return holder && holder.userId !== user.id ? { taken: true as const, holder } : { taken: false as const, result: await work(holder) }
      })
      if (!got.taken) return got.result
      const push = waited ? undefined : pushes.get(got.holder.id)
      if (!push) {
        const owner = await storage.getUser(got.holder.userId)
        throw new BranchTakenError({
          name: owner?.displayName ?? "Somebody else",
          branch,
          since: got.holder.heldSince ?? got.holder.updatedAt,
        })
      }
      // That push may turn out to hold nothing unfinished.
      let timer: NodeJS.Timeout | undefined
      await Promise.race([push.ended, new Promise((done) => (timer = setTimeout(done, WAIT_FOR_PUSH_MS)))])
      clearTimeout(timer)
    }
  }

  /** Saves what a push brought. Null when it brought nothing. */
  const countPush = async ({ version, project }: { version: WorkingVersion; project: Project }): Promise<WorkingVersion | null> => {
    const ref = liveRef(version.userId, version.id)
    const facts = await store.facts(project.id, ref, version.branch)
    if (!facts || facts.commit === version.commitSha) return null
    const entries = await store.entries(project.id, ref, version.commitSha)
    await storage.addWorkingVersionEntries(
      entries.map((e) => ({ versionId: version.id, commitSha: e.commit, kind: e.kind, createdAt: e.at, files: e.files })),
    )
    return storage.updateWorkingVersion(version.id, {
      commitSha: facts.commit,
      uncommittedFiles: facts.uncommittedFiles,
      unpushedCommits: facts.unpushedCommits,
      updatedAt: new Date(now()).toISOString(),
      problem: null,
    })
  }

  const refresh = async (project: Project, force = false): Promise<void> => {
    const repo = project.repoConfig
    const app = deps.github.appClient
    if (!repo || !app) return
    if (!force && now() - (refreshedAt.get(project.id) ?? 0) < REFRESH_EVERY_MS) return
    refreshedAt.set(project.id, now())
    await lock.run(`github:${project.id}`, async () => {
      await store.ensure(project.id)
      const { token } = await app.createInstallationToken(repo.installationId)
      const api = deps.github.config.githubApp?.apiBaseUrl ?? "https://api.github.com"
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64")
      await store.refresh(project.id, {
        url: `https://${new URL(api).host.replace(/^api\./, "")}/${repo.owner}/${repo.name}.git`,
        authHeader: `Authorization: basic ${basic}`,
      })
    })
    await holding(project.id, async () => {
      const versions = await storage.listWorkingVersions(project.id)
      for (const version of versions) await recount(version)
      for (const branch of new Set(versions.map((version) => version.branch))) await settle(project, branch)
    })
    changed(project.id)
  }
  const refreshOrLog = (project: Project): Promise<void> =>
    refresh(project).catch((error: unknown) => console.error("[viewer] could not fetch from GitHub:", error))

  const noteRunner = (projectId: string, versionId: string, status: RunnerStatus | null): void => {
    if (status?.failed && status.shownAt) installFailed.set(versionId, { showing: status.shownAt })
    else installFailed.delete(versionId)
    changed(projectId)
  }

  const watch = (version: WorkingVersion): void => {
    if (watched.has(version.id)) return
    watched.add(version.id)
    launcher.subscribe(version.id, () => changed(version.projectId))
  }

  const spec = (version: WorkingVersion, project: Project): RunnerSpec => ({
    versionId: version.id,
    ref: liveRef(version.userId, version.id),
    installCommand: project.repoConfig?.installCommand ?? "npm ci",
  })

  const start = async (version: WorkingVersion, project: Project): Promise<void> => {
    watch(version)
    await launcher.open(spec(version, project))
    // It may have fetched its files before the newest push, and only it knows
    // whether an install failed, so it is asked even when it has just started.
    noteRunner(project.id, version.id, await launcher.update(version.id))
  }

  const view = async (version: WorkingVersion): Promise<WorkingVersionView> => {
    watch(version)
    const owner = await storage.getUser(version.userId)
    return {
      id: version.id,
      branch: version.branch,
      owner: { id: version.userId, name: owner?.displayName ?? "Removed member" },
      uncommittedFiles: version.uncommittedFiles,
      unpushedCommits: version.unpushedCommits,
      commitsToPull: await store.behind(version.projectId, liveRef(version.userId, version.id), version.branch).catch(() => 0),
      updatedAt: version.updatedAt,
      problem: version.problem,
      process: launcher.status(version.id),
      waitingForMemory: launcher.waitingForMemory(version.id),
      installFailed: installFailed.get(version.id) ?? null,
    }
  }

  return {
    refresh,
    start,
    view,
    async findOrCreate(user, project, branch) {
      return lock.run(`create:${project.id}:${user.id}`, async () => {
        // GitHub's branches first, so the laptop only sends what GitHub doesn't have.
        await store.ensure(project.id)
        await refreshOrLog(project)
        return withBranch(user, project, branch, async () => {
          const known = (await storage.listWorkingVersions(project.id)).find((v) => v.userId === user.id && v.branch === branch)
          return known ?? storage.createWorkingVersion({ id: newVersionId(), projectId: project.id, userId: user.id, branch })
        })
      })
    },
    async assertFree(user, version, project) {
      // The other person's work may have reached GitHub by now.
      await refreshOrLog(project)
      await withBranch(user, project, version.branch, async () => undefined)
    },
    async own(user, versionId) {
      const found = await withProject(versionId)
      if (!found || found.version.userId !== user.id || !maySync(user)) return null
      return (await canRead(user, found.project)) ? found : null
    },
    async readableProject(user, projectId) {
      const project = await storage.getProject(projectId)
      return project && (await canRead(user, project)) ? project : null
    },
    async readable(user, versionId) {
      const found = await withProject(versionId)
      return found && (await canRead(user, found.project)) ? found : null
    },
    local: withProject,
    async authorizeGit(req, versionId, step) {
      const key = bearerOf(req)
      if (key === null) return null
      const found = await withProject(versionId)
      if (!found) return null
      const grant = { repoDir: store.dirFor(found.project.id), ref: liveRef(found.version.userId, versionId) }
      if (launcher.versionForKey(key) === versionId) return { ...grant, canWrite: false }
      const verified = await verifyMachineToken({ storage }, key)
      if (!verified?.token.scopes.includes("sync")) return null
      const { version, project } = found
      if (version.userId !== verified.user.id || !(await maySyncProject(verified.user, project))) return null
      if (step === "read") return { ...grant, canWrite: true }
      try {
        await withBranch(verified.user, project, version.branch, async (holder) => {
          if (step !== "push") return
          // Before the files arrive, so that nobody else gets the branch meanwhile.
          if (!holder) await storage.updateWorkingVersion(versionId, { heldSince: new Date(now()).toISOString() })
          beginPush(versionId)
        })
      } catch (error) {
        if (error instanceof BranchTakenError) return null
        throw error
      }
      return { ...grant, canWrite: true }
    },
    async onPushed(versionId) {
      const project = (await withProject(versionId))?.project
      if (!project) return endPush(versionId)
      const updated = await holding(project.id, async () => {
        try {
          const found = await withProject(versionId)
          return found && (await countPush(found))
        } finally {
          endPush(versionId)
          const version = await storage.getWorkingVersion(versionId)
          if (version) await settle(project, version.branch)
        }
      })
      if (!updated) return
      changed(project.id)
      // Not waited for: the laptop's push is done, and an install can take minutes.
      void (async () => {
        launcher.touch(versionId)
        await launcher.filesChanged(versionId)
        await start(updated, project)
      })().catch((error: unknown) => console.error(`[viewer] working version ${versionId}:`, error))
      void refreshOrLog(project)
    },
    async rename(user, version, project, branch) {
      await withBranch(user, project, branch, async () => {
        await storage.updateWorkingVersion(version.id, { branch })
        for (const name of new Set([version.branch, branch])) await settle(project, name)
      })
      changed(project.id)
    },
    async report(versionId, problem) {
      const version = await storage.updateWorkingVersion(versionId, { problem })
      changed(version.projectId)
    },
    async list(projectId) {
      const versions = await storage.listWorkingVersions(projectId)
      return Promise.all(versions.filter((v) => v.uncommittedFiles > 0 || v.unpushedCommits > 0).map(view))
    },
    subscribe(projectId, listener) {
      const set = listeners.get(projectId) ?? new Set()
      listeners.set(projectId, set.add(listener))
      return () => {
        set.delete(listener)
        if (set.size === 0 && listeners.get(projectId) === set) listeners.delete(projectId)
      }
    },
    async removeProject(projectId, deleteRows) {
      for (const version of await storage.listWorkingVersions(projectId)) await launcher.stop(version.id)
      await deleteRows()
      // The project is gone by now, so a folder left behind is not a failed delete.
      await store.remove(projectId).catch((error: unknown) => console.error("[viewer] could not delete a git folder:", error))
    },
  }
}
