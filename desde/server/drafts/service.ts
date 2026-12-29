import { randomUUID } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { syncProblemText } from "../../../src/lib/sync-problem"
import { canReadProject, loadProjectReadPolicy, makeProjectMembership } from "../auth/authorize"
import { verifyMachineToken } from "../auth/machine-token"
import { createPushedWork, repoKey } from "../builds/pushed-work"
import type { GitGrant } from "./git-http"
import type { GithubRuntime } from "../github-runtime"
import { createKeyedLock } from "../shared/keyed-lock"
import type { RunnerStatus } from "../../runner/updater"
import type { PausedFor } from "../serve/process-state"
import type { ProcessStatus } from "../serve/prototype-processes"
import { projectAtBranch } from "../branches/pushed"
import type { FirstBuildState } from "../branches/shown-key"
import type { Project, StorageAdapter, User, WorkingVersion, WorkingVersionEntry, WorkingVersionProblem } from "../shared/storage/types"
import type { ChangedLines } from "./changed-lines"
import type { GitStore, StoredEntry } from "./git-store"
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
  /** One for each clone that has one, the newest first. */
  problems: (WorkingVersionProblem & { id: string })[]
  process: ProcessStatus
  waitingForMemory: boolean
  /** Why it is paused. Null when it isn't, and when the server doesn't know, as after a restart. */
  pausedFor: PausedFor | null
  /** Set when the newest packages could not be installed. */
  installFailed: { showing: string } | null
}

/** Somebody else who is working on the same branch. */
export interface AlsoWorking {
  /** Their version of the branch. */
  version: string
  name: string
  changedAt: string
}

/** Where a person's laptop is, seen from a page of theirs that shows one branch. */
export interface LaptopState {
  /** The branch the page shows. */
  page: string
  /** Whether that branch is checked out in a copy of the repo that syncs. */
  isCheckedOut: boolean
  /** The checked-out branch that was synced last. */
  on: string
  /** The branch where files changed last, or that the laptop went to, and when. Null while this server has seen neither. */
  changed: { branch: string; at: number } | null
  /** When this server started. */
  since: string
}

export interface WorkingVersions {
  /** The person's version for a branch. An older one with the same branch name is used again. */
  findOrCreate(user: User, project: Project, branch: string): Promise<WorkingVersion>
  /** The version, when this person owns it and may still sync it. */
  own(user: User, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  /** The project, when this signed-in person may open it. */
  readableProject(user: User | null, projectId: string): Promise<Project | null>
  /**
   * The version, when this signed-in person may open it. Only its owner may:
   * unpushed work is private, also from admins.
   */
  readable(user: User | null, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  /**
   * This person's version of a branch, when the branch's link shows that instead
   * of the last build: while they have work that is not on GitHub, while a push
   * of it is being built, and as long as there is no build at all.
   */
  toShow(
    user: User,
    project: Project,
    branch: string,
    last: { built: { commit: string | null } | null; state: FirstBuildState },
  ): Promise<WorkingVersion | null>
  /** The version, for a page on the owner's own machine, where the address itself is the access. */
  local(versionId: string): Promise<{ version: WorkingVersion; project: Project } | null>
  authorizeGit(req: IncomingMessage, versionId: string): Promise<GitGrant | null>
  onPushed(versionId: string): Promise<void>
  rename(versionId: string, branch: string): Promise<void>
  /**
   * Notes that the owner has this version's branch checked out, and no longer
   * `left`, their version of another branch. Returns who else is working on the
   * branch: people who have unfinished work there and have it checked out.
   */
  checkedOut(user: User, version: WorkingVersion, project: Project, left: string | null): Promise<AlsoWorking[]>
  /** Null for somebody who has not synced this project. Without `branch`, the page shows the main one. */
  laptop(user: User | null, projectId: string, branch?: string): Promise<LaptopState | null>
  /** What one clone of the repo says after a sync. Only that clone can say that its problem is over. */
  report(versionId: string, clone: string, problem: WorkingVersionProblem | null): Promise<void>
  /**
   * This person's versions with changes that are not on GitHub yet, and the
   * ones they have checked out, most recently changed first.
   */
  list(projectId: string, userId: string): Promise<WorkingVersionView[]>
  view(version: WorkingVersion): Promise<WorkingVersionView>
  /**
   * This person's own last changes on a branch, newest first, also after they
   * were pushed. Without `branch`, on the main one. Null when they have no
   * version there.
   */
  history(user: User | null, projectId: string, branch: string | undefined, limit: number): Promise<{ versionId: string; entries: WorkingVersionEntry[] } | null>
  /** Another value as soon as that history has changed. */
  historyMark(user: User | null, projectId: string, branch: string | undefined): Promise<string | null>
  /** The lines that one entry of this version changed, or null when there is no such entry. */
  changedLines(version: WorkingVersion, entryId: string): Promise<ChangedLines | null>
  /** Starts it when it isn't running, and brings it up to date. */
  start(version: WorkingVersion, project: Project): Promise<void>
  /**
   * The owner has its page open, until the returned function is called. A sync
   * starts a version only then. One that arrived while no page was open starts
   * it now: after a server restart, a sync can be faster than the open page.
   * So does a page that `lostItsServer`: it was open while the server restarted.
   * Once no page is open, the version makes room when another needs the memory.
   */
  pageOpened(version: WorkingVersion, project: Project, lostItsServer?: boolean): () => void
  /** Fetches GitHub's branches, builds what was pushed, and counts again. At most once a minute per project unless forced. */
  refresh(project: Project, force?: boolean): Promise<void>
  subscribe(projectId: string, listener: () => void): () => void
  /** After the project got another repo, or none: stops the programs of the versions that are hidden now. */
  repoChanged(projectId: string): Promise<void>
  /**
   * Deletes the project's rows, then stops its programs and deletes its git
   * history. In that order, so a failed delete loses nothing.
   */
  removeProject(projectId: string, deleteRows: () => Promise<void>): Promise<void>
}

const REFRESH_EVERY_MS = 60_000

export function maySync(user: User): boolean {
  return user.status === "active" && (user.role === "admin" || user.role === "editor")
}

/** Two reports are about the same problem when the page says the same about both. */
function isSameProblem(a: WorkingVersionProblem, b: WorkingVersionProblem): boolean {
  const [one, other] = [a, b].map((problem) => JSON.stringify(syncProblemText(problem, "page")))
  return one === other
}

const isUnfinished = (version: WorkingVersion): boolean => version.uncommittedFiles > 0 || version.unpushedCommits > 0

export function bearerOf(req: Pick<IncomingMessage, "headers">): string | null {
  return /^bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "")?.[1] ?? null
}

/** One version for each branch name: the one that was synced last. Keeps the order. */
function newestPerBranch(versions: WorkingVersion[]): WorkingVersion[] {
  const syncedAt = (v: WorkingVersion): string => v.syncedAt ?? v.updatedAt
  return versions.filter((v) => !versions.some((other) => other.branch === v.branch && syncedAt(other) > syncedAt(v)))
}

export function createWorkingVersions(deps: {
  storage: StorageAdapter
  store: GitStore
  launcher: RunnerLauncher
  github: Pick<GithubRuntime, "appClient" | "config" | "buildQueue">
  now?: () => number
}): WorkingVersions {
  const { storage, store, launcher } = deps
  const now = deps.now ?? Date.now
  const lock = createKeyedLock()
  const listeners = new Map<string, Set<() => void>>()
  const refreshedAt = new Map<string, number>()
  const installFailed = new Map<string, { showing: string }>()
  const watched = new Set<string>()
  const pushedWork = createPushedWork({ storage, queue: () => deps.github.buildQueue, branches: store.branches })
  /** How many pages show each version now. */
  const openPages = new Map<string, number>()
  /** Versions with work that came in while they weren't running and no page was open. */
  const notStarted = new Set<string>()
  const since = new Date(now()).toISOString()
  /** Where each person changed something last, per project. An open page of theirs goes there. */
  const lastChange = new Map<string, { versionId: string; at: number }>()
  const changeKey = (userId: string, projectId: string): string => `${userId} ${projectId}`
  const noteChange = ({ userId, projectId, id }: WorkingVersion): void =>
    void lastChange.set(changeKey(userId, projectId), { versionId: id, at: now() })
  const changed = (projectId: string): void => {
    for (const listener of listeners.get(projectId) ?? []) listener()
  }

  const canRead = async (user: User | null, project: Project): Promise<boolean> =>
    user !== null &&
    user.status === "active" &&
    canReadProject({ user, isAdmin: false }, project, makeProjectMembership(storage), await loadProjectReadPolicy(storage))

  /**
   * A version belongs to the repo it was made from. While its project uses
   * another repo, or none, it is kept and is nowhere to be seen.
   */
  const isOfRepo = (version: WorkingVersion, project: Project | null): boolean =>
    !!project?.repoConfig && version.repo === repoKey(project.repoConfig)

  const versionsOf = async (projectId: string): Promise<WorkingVersion[]> => {
    const project = await storage.getProject(projectId)
    return (await storage.listWorkingVersions(projectId)).filter((version) => isOfRepo(version, project))
  }

  const withProject = async (versionId: string): Promise<{ version: WorkingVersion; project: Project } | null> => {
    const version = await storage.getWorkingVersion(versionId)
    const project = version ? await storage.getProject(version.projectId) : null
    return version && project && isOfRepo(version, project) ? { version, project } : null
  }

  const readable = async (user: User | null, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null> => {
    const found = await withProject(versionId)
    if (!found || found.version.userId !== user?.id) return null
    return (await canRead(user, found.project)) ? found : null
  }

  const own = async (user: User, versionId: string): Promise<{ version: WorkingVersion; project: Project } | null> =>
    maySync(user) ? readable(user, versionId) : null

  const recount = async (version: WorkingVersion): Promise<void> => {
    const facts = await store.facts(version.projectId, liveRef(version.userId, version.id), version.branch)
    if (facts) {
      await storage.updateWorkingVersion(version.id, {
        uncommittedFiles: facts.uncommittedFiles,
        unpushedCommits: facts.unpushedCommits,
      })
    }
  }

  /**
   * This person's version of a branch. A branch can get the name of an older one,
   * which keeps its work, so there may be two. The one synced last is on the laptop.
   */
  const ofBranch = async (user: User, projectId: string, branch: string): Promise<WorkingVersion | undefined> =>
    newestPerBranch((await versionsOf(projectId)).filter((v) => v.userId === user.id && v.branch === branch))[0]

  const historyOf = async (user: User | null, projectId: string, branch: string | undefined): Promise<WorkingVersion | null> => {
    const project = await storage.getProject(projectId)
    const page = branch ?? project?.repoConfig?.branch
    if (user === null || !project || page === undefined || !(await canRead(user, project))) return null
    return (await ofBranch(user, projectId, page)) ?? null
  }

  /**
   * Adds what a push brought to a version's history. Every sync of a Claude turn
   * goes into the turn's one entry: it starts where the first one started, and
   * ends at the last one. A turn that took everything back has no entry.
   */
  const addToHistory = async ({ id: versionId, projectId }: WorkingVersion, found: StoredEntry[]): Promise<void> => {
    const entries = new Map<string, WorkingVersionEntry>()
    const gone = new Set<string>()
    for (const { turn, commit, base, at, files: own, said, ...entry } of found) {
      const id = turn ?? commit
      const before = entries.get(id) ?? (turn === null || gone.has(id) ? null : await storage.getWorkingVersionEntry(versionId, id))
      let files = own
      if (before?.baseSha) {
        const touched = new Set([...before.files, ...own])
        files = (await store.changedFiles(projectId, before.baseSha, commit)).filter((file) => touched.has(file))
      }
      // Out and in again, so that it is the newest one.
      entries.delete(id)
      if (files.length === 0) {
        gone.add(id)
        continue
      }
      gone.delete(id)
      entries.set(id, { ...entry, versionId, id, commitSha: commit, baseSha: before?.baseSha ?? base, createdAt: at, files, said: said ?? before?.said ?? null })
    }
    await storage.saveWorkingVersionEntries(versionId, [...entries.values()], [...gone])
  }

  const refresh = async (project: Project, force = false): Promise<void> => {
    const repo = project.repoConfig
    const app = deps.github.appClient
    if (!repo || !app) return
    if (!force && now() - (refreshedAt.get(project.id) ?? 0) < REFRESH_EVERY_MS) return
    refreshedAt.set(project.id, now())
    await lock.run(`github:${project.id}`, async () => {
      // It may have been deleted while this waited, and nothing would remove a new folder.
      if (!(await storage.getProject(project.id))) return
      await store.ensure(project.id)
      const { token } = await app.createInstallationToken(repo.installationId)
      const api = deps.github.config.githubApp?.apiBaseUrl ?? "https://api.github.com"
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64")
      await pushedWork.look(project, () =>
        store.refresh(project.id, {
          url: `https://${new URL(api).host.replace(/^api\./, "")}/${repo.owner}/${repo.name}.git`,
          authHeader: `Authorization: basic ${basic}`,
        }),
      )
    })
    for (const version of await versionsOf(project.id)) await recount(version)
    changed(project.id)
  }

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
    notStarted.delete(version.id)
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
      problems: version.problems.map(({ id, state, files, detail }) => ({ id, state, files, detail })),
      process: launcher.status(version.id),
      waitingForMemory: launcher.waitingForMemory(version.id),
      pausedFor: launcher.pausedFor(version.id),
      installFailed: installFailed.get(version.id) ?? null,
    }
  }

  return {
    refresh,
    start,
    view,
    async history(user, projectId, branch, limit) {
      const version = await historyOf(user, projectId, branch)
      return version && { versionId: version.id, entries: await storage.listWorkingVersionEntries(version.id, limit) }
    },
    async historyMark(user, projectId, branch) {
      const version = await historyOf(user, projectId, branch)
      // Every push moves it, also one that takes an entry away.
      return version && `${version.id} ${version.commitSha ?? ""}`
    },
    async changedLines(version, entryId) {
      const entry = await storage.getWorkingVersionEntry(version.id, entryId)
      return entry && store.lines(version.projectId, { base: entry.baseSha, commit: entry.commitSha, files: entry.files })
    },
    async findOrCreate(user, project, branch) {
      return lock.run(`create:${project.id}:${user.id}`, async () => {
        const known = await ofBranch(user, project.id, branch)
        // GitHub's branches first, so the laptop only sends what GitHub doesn't have.
        await store.ensure(project.id)
        await refresh(project).catch((error: unknown) => console.error("[viewer] could not fetch from GitHub:", error))
        const repo = project.repoConfig && repoKey(project.repoConfig)
        return known ?? storage.createWorkingVersion({ id: newVersionId(), projectId: project.id, userId: user.id, branch, repo })
      })
    },
    own,
    async readableProject(user, projectId) {
      const project = await storage.getProject(projectId)
      const ctx = { user: user?.status === "active" ? user : null, isAdmin: false }
      return project && (await canReadProject(ctx, project, makeProjectMembership(storage), await loadProjectReadPolicy(storage)))
        ? project
        : null
    },
    readable,
    async toShow(user, project, branch, { built, state }) {
      const version = await ofBranch(user, project.id, branch)
      if (!version) return null
      if (isUnfinished(version)) return version
      if (built === null) return state === "failed" ? null : version
      const building = state === "building" || state === "waiting"
      if (!building || built.commit === null) return null
      return (await store.isIn(project.id, liveRef(user.id, version.id), built.commit)) ? null : version
    },
    local: withProject,
    async authorizeGit(req, versionId) {
      const key = bearerOf(req)
      if (key === null) return null
      const found = await withProject(versionId)
      if (!found) return null
      const grant = { repoDir: store.dirFor(found.project.id), ref: liveRef(found.version.userId, versionId) }
      if (launcher.versionForKey(key) === versionId) return { ...grant, canWrite: false }
      const verified = await verifyMachineToken({ storage }, key)
      if (!verified?.token.scopes.includes("sync")) return null
      if (found.version.userId !== verified.user.id || !maySync(verified.user)) return null
      return (await canRead(verified.user, found.project)) ? { ...grant, canWrite: true } : null
    },
    async onPushed(versionId) {
      // One at a time: two syncs of a turn can arrive right after each other, and they change the same entry.
      const pushed = await lock.run(`history:${versionId}`, async () => {
        const found = await withProject(versionId)
        if (!found) return null
        const { version, project } = found
        const ref = liveRef(version.userId, versionId)
        const facts = await store.facts(project.id, ref, version.branch)
        if (!facts || facts.commit === version.commitSha) return null
        const entries = await store.entries(project.id, ref, version.commitSha)
        await addToHistory(version, entries)
        const updated = await storage.updateWorkingVersion(versionId, {
          commitSha: facts.commit,
          uncommittedFiles: facts.uncommittedFiles,
          unpushedCommits: facts.unpushedCommits,
          updatedAt: new Date(now()).toISOString(),
        })
        // The end of a turn can bring only what Claude said.
        if (entries.some((entry) => entry.files.length > 0)) noteChange(version)
        return { updated, project }
      })
      if (!pushed) return
      const { updated, project } = pushed
      changed(project.id)
      // Not waited for: the laptop's push is done, and an install can take minutes.
      void (async () => {
        launcher.touch(versionId)
        await launcher.filesChanged(versionId)
        const { state } = launcher.status(versionId)
        if (state === "running" || state === "starting" || openPages.has(versionId)) await start(updated, project)
        else notStarted.add(versionId)
      })().catch((error: unknown) => console.error(`[viewer] working version ${versionId}:`, error))
      void refresh(project).catch((error: unknown) => console.error("[viewer] could not fetch from GitHub:", error))
    },
    async rename(versionId, branch) {
      const before = await withProject(versionId)
      // Their comments first, so that an open page that goes to the new name finds
      // them there. A pushed branch keeps its comments: everyone else still has it.
      if (before && !(await projectAtBranch(storage, before.project, before.version.branch))) {
        const { userId, branch: from } = before.version
        await storage.moveComments(before.project.id, { authorUid: `user:${userId}`, from, to: branch })
      }
      const version = await storage.updateWorkingVersion(versionId, { branch })
      changed(version.projectId)
    },
    async checkedOut(user, version, project, left) {
      const before = left !== null && left !== version.id ? await own(user, left) : null
      // The new one first: an open page that looks in between must not see a laptop that is nowhere.
      await storage.updateWorkingVersion(version.id, { checkedOut: true, syncedAt: new Date(now()).toISOString() })
      if (before) await storage.updateWorkingVersion(before.version.id, { checkedOut: false })
      if (before) noteChange(version)
      changed(project.id)
      // Somebody's work may have reached GitHub by now.
      await refresh(project).catch((error: unknown) => console.error("[viewer] could not fetch from GitHub:", error))
      const others = new Map<string, AlsoWorking>()
      for (const other of await versionsOf(project.id)) {
        if (other.branch !== version.branch || other.userId === user.id || others.has(other.userId)) continue
        if (!other.checkedOut || !isUnfinished(other)) continue
        const owner = await storage.getUser(other.userId)
        if (!owner || !maySync(owner) || !(await canRead(owner, project))) continue
        others.set(other.userId, { version: other.id, name: owner.displayName, changedAt: other.updatedAt })
      }
      return [...others.values()]
    },
    async laptop(user, projectId, branch) {
      const page = branch ?? (await storage.getProject(projectId))?.repoConfig?.branch
      if (user === null || page === undefined) return null
      const versions = (await versionsOf(projectId)).filter((v) => v.userId === user.id)
      const checkedOut = versions.filter((v) => v.checkedOut)
      const [last] = checkedOut.sort((a, b) => (b.syncedAt ?? "").localeCompare(a.syncedAt ?? ""))
      if (!last) return null
      const change = lastChange.get(changeKey(user.id, projectId))
      // By its id, because a branch can get another name.
      const where = versions.find((v) => v.id === change?.versionId)
      return {
        page,
        isCheckedOut: checkedOut.some((v) => v.branch === page),
        on: last.branch,
        changed: change && where ? { branch: where.branch, at: change.at } : null,
        since,
      }
    },
    async report(versionId, clone, problem) {
      await lock.run(`problems:${versionId}`, async () => {
        const before = (await storage.getWorkingVersion(versionId))?.problems ?? []
        const others = before.filter((other) => other.clone !== clone)
        const last = before.find((other) => other.clone === clone)
        const id = problem && last && isSameProblem(last, problem) ? last.id : randomUUID()
        const version = await storage.updateWorkingVersion(versionId, {
          problems: problem ? [{ id, clone, ...problem }, ...others] : others,
        })
        changed(version.projectId)
      })
    },
    async list(projectId, userId) {
      const versions = newestPerBranch((await versionsOf(projectId)).filter((v) => v.userId === userId))
      return Promise.all(
        versions.filter((version) => version.checkedOut || isUnfinished(version)).map(view),
      )
    },
    pageOpened(version, project, lostItsServer = false) {
      openPages.set(version.id, (openPages.get(version.id) ?? 0) + 1)
      launcher.setPageOpen(version.id, true)
      if (lostItsServer || notStarted.has(version.id)) {
        void start(version, project).catch((error: unknown) => console.error(`[viewer] working version ${version.id}:`, error))
      }
      return () => {
        const left = (openPages.get(version.id) ?? 1) - 1
        if (left > 0) {
          openPages.set(version.id, left)
          return
        }
        openPages.delete(version.id)
        launcher.setPageOpen(version.id, false)
      }
    },
    subscribe(projectId, listener) {
      const set = listeners.get(projectId) ?? new Set()
      listeners.set(projectId, set.add(listener))
      return () => {
        set.delete(listener)
        if (set.size === 0 && listeners.get(projectId) === set) listeners.delete(projectId)
      }
    },
    async repoChanged(projectId) {
      const project = await storage.getProject(projectId)
      for (const version of await storage.listWorkingVersions(projectId)) {
        if (!isOfRepo(version, project)) await launcher.stop(version.id)
      }
      changed(projectId)
    },
    async removeProject(projectId, deleteRows) {
      const versions = await storage.listWorkingVersions(projectId)
      await deleteRows()
      // Only now: an open page could start a version again while its project is still there.
      // The project is gone, so something left behind is not a failed delete.
      for (const { id } of versions) {
        await launcher.stop(id).catch((error: unknown) => console.error(`[viewer] could not stop ${id}:`, error))
      }
      // Not waited for: a fetch that is still running can take minutes, and it writes to the same folder.
      void lock
        .run(`github:${projectId}`, () => store.remove(projectId))
        .catch((error: unknown) => console.error("[viewer] could not delete a git folder:", error))
    },
  }
}
