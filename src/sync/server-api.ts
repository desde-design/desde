import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import type { BranchLink } from "./link"
import { userDir, type AlsoWorking, type LastSync, type PrototypeAddress } from "./state"

const connectionsFile = (): string => join(userDir(), "connections.json")

type Connections = Record<string, { token: string }>

async function readConnections(): Promise<Connections> {
  try {
    return JSON.parse(await readFile(connectionsFile(), "utf8")) as Connections
  } catch {
    return {}
  }
}

export async function readToken(server: string): Promise<string | null> {
  return (await readConnections())[server]?.token ?? null
}

/** Every Desde this computer is signed in to. */
export const signedInServers = async (): Promise<string[]> => Object.keys(await readConnections())

/** One token per server, in a file only this user can read. */
export async function saveToken(server: string, token: string): Promise<void> {
  const file = connectionsFile()
  const all = { ...(await readConnections()), [server]: { token } }
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const next = `${file}.${process.pid}`
  await writeFile(next, JSON.stringify(all, null, 2), { mode: 0o600 })
  await chmod(next, 0o600)
  await rename(next, file)
}

export class ServerError extends Error {
  constructor(
    message: string,
    /** Null when nobody answered. */
    readonly status: number | null,
  ) {
    super(message)
  }
}

export async function callServer<T>(
  server: string,
  method: string,
  path: string,
  body: unknown,
  token: string | null,
): Promise<T> {
  let answer: Response
  try {
    answer = await fetch(`${server}/api/v1${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    })
  } catch (error) {
    // `fetch` only says "fetch failed". The reason is one level down.
    const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error
    throw new ServerError(`No answer from ${server}. ${reason instanceof Error ? reason.message : String(reason)}`, null)
  }
  const text = await answer.text()
  if (answer.ok) return (text ? JSON.parse(text) : undefined) as T
  let message = `Desde answered ${answer.status}`
  try {
    message = (JSON.parse(text) as { error?: string }).error ?? message
  } catch {
    // Not JSON: keep the status.
  }
  throw new ServerError(message, answer.status)
}

export interface SyncProject {
  id: string
  name: string
  owner: string
  repo: string
  /** `owner/name`, in lower case, of every name the repo had before. */
  formerNames?: string[]
}

export async function listProjects(server: string, token: string): Promise<SyncProject[]> {
  return (await callServer<{ projects: SyncProject[] }>(server, "GET", "/plugin/projects", undefined, token)).projects
}

export async function openDraft(server: string, token: string, projectId: string, branch: string): Promise<BranchLink> {
  const { id, ref } = await callServer<{ id: string; ref: string }>(server, "POST", "/plugin/drafts", { projectId, branch }, token)
  return { projectId, draftId: id, ref }
}

export function renameDraft(server: string, token: string, id: string, branch: string): Promise<void> {
  return callServer(server, "PUT", `/plugin/drafts/${id}/branch`, { branch }, token)
}

/**
 * Says which version this checkout is on now, and which one it left. Returns
 * who else is working on the branch, the path of the branch's page, and the
 * project's name.
 */
export function tellCheckout(
  server: string,
  token: string,
  id: string,
  left: string | null,
  /** Also ask for the prototype's own address. */
  prototype = false,
): Promise<{ others: AlsoWorking[]; link?: string; project?: string; prototype?: PrototypeAddress }> {
  return callServer(server, "PUT", `/plugin/drafts/${id}/checkout`, { left, ...(prototype ? { prototype } : {}) }, token)
}

/** What the server should show about a sync that did not finish. Null clears what this clone said before. */
export function problemOf(outcome: LastSync["outcome"]): { state: string; files: string[]; detail: string } | null {
  switch (outcome.state) {
    case "conflict":
    case "needs-choice":
      return { state: outcome.state, files: outcome.files, detail: "" }
    case "paused":
      return { state: "paused", files: [], detail: outcome.reason }
    case "refused":
      return { state: "refused", files: [], detail: outcome.detail }
    case "busy":
      return { state: "busy", files: [], detail: "" }
    case "crashed":
      // The details can hold folder names from this computer, so they stay here.
      return { state: "crashed", files: [], detail: "" }
    default:
      return null
  }
}

/** `clone` is the one that synced. The server keeps the problems of the other ones. */
export function reportProblem(server: string, token: string, id: string, clone: string, outcome: LastSync["outcome"]): Promise<void> {
  return callServer(server, "PUT", `/plugin/drafts/${id}/problem`, { clone, problem: problemOf(outcome) }, token)
}
