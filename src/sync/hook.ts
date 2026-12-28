import { spawn } from "node:child_process"
import { clearAgent, keepAgents, markAgent } from "./agents"
import { readCheckoutState } from "./checkout-state"
import { mayConnectByItself } from "./connect"
import { tryGit } from "./git"
import { isNewAddress, readBranchLink, readRepoLink } from "./link"
import { addressMessage, alsoWorkingMessage, CHECK_RULE, messageFor } from "./messages"
import { firstSentence } from "./said"
import { takeSnapshot, type EntryKind } from "./snapshot"
import {
  anyTurnActive,
  clearEnded,
  clearTurn,
  clearUnsure,
  isInTurn,
  markUnsure,
  readEnded,
  readLast,
  setTurn,
  stateDir,
  takeNotice,
  whoEdited,
  writeEnded,
  writeLast,
  type LastSync,
} from "./state"
import {
  forgetTurnFolders,
  hasAgents,
  readTurnFolders,
  saveTurnFolders,
  takeOverAgents,
  withFolder,
  type TurnFolder,
} from "./turn-folders"

export interface HookInput {
  hook_event_name: string
  session_id: string
  cwd: string
  source?: string
  reason?: string
  /** Claude's whole answer. After an API error, the error. After Esc, there is none. */
  last_assistant_message?: string
  /** Only `Stop` has it. After Esc or an API error, nobody says what still runs. */
  background_tasks?: { id?: string; type: string; status?: string }[]
  /** Which agent started or ended. */
  agent_id?: string
}

export interface HookAnswer {
  /** A line that Claude Code shows the person. Claude doesn't see it. */
  person: string | null
  /** A text for Claude. The person doesn't see it. */
  claude: string | null
}
const NOTHING: HookAnswer = { person: null, claude: null }

const AGENTS = new Set(["subagent", "workflow", "teammate"])
/** Reasons for `SessionEnd` where only the conversation ends. */
const LEAVING = new Set(["clear", "resume"])

export interface HookDeps {
  /** Claude Code's process id. */
  claudePid: number
  /** Starts a sync that goes on after this hook has ended. */
  startSync: (repo: string, kind: EntryKind) => void
}

/** The checkout around `cwd`, or null when there is none, or no longer. */
async function checkoutAround(cwd: string): Promise<string | null> {
  // Git can't start in a folder that is gone.
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"]).catch(() => null)
  return top?.code === 0 ? top.stdout.trim() : null
}

/** The checkout around `cwd`, or null when it isn't connected or no longer exists. */
async function connectedFolder(cwd: string): Promise<TurnFolder | null> {
  const repo = await checkoutAround(cwd)
  if (repo === null) return null
  // The one rule that protects every other repo: not connected, nothing happens.
  return (await readRepoLink(repo)) ? { repo, dir: await stateDir(repo) } : null
}

/** Keeps what the entry of this turn will say. */
async function saveWords(input: HookInput, dir: string): Promise<void> {
  const { session_id: session, hook_event_name: event } = input
  if (event === "Stop") return writeEnded(dir, { session, said: firstSentence(input.last_assistant_message), stopped: false })
  // Quitting while agents work: the turn itself had ended, and has its words.
  if (event === "SessionEnd" && !(await isInTurn(dir, session)) && (await readEnded(dir))) return
  await writeEnded(dir, { session, said: null, stopped: true })
}

/** Syncs every folder the turn worked in. While its agents run, those syncs wait. */
async function endTurn(input: HookInput, deps: HookDeps, folders: TurnFolder[]): Promise<void> {
  const tasks = input.background_tasks ?? []
  const working = tasks.filter((task) => AGENTS.has(task.type) && (task.status ?? "running") === "running")
  const agents = working.length
  if (input.background_tasks && folders.length > 0) {
    await keepAgents(deps.claudePid, working.flatMap((task) => (task.id ? [task.id] : [])))
  }
  const waiting: TurnFolder[] = []
  for (const folder of folders) {
    // A folder deleted during the turn can now belong to the repo around it.
    const connected = (await connectedFolder(folder.repo))?.repo === folder.repo
    // Before its mark goes: from then on, any sync can save the work.
    if (connected) await saveWords(input, folder.dir)
    if (connected && agents > 0) {
      await setTurn(folder.dir, input.session_id, deps.claudePid, false, agents)
      waiting.push(folder)
    } else {
      await clearTurn(folder.dir, input.session_id)
    }
    if (!connected) continue
    if (input.background_tasks) await clearUnsure(folder.dir, deps.claudePid)
    else await markUnsure(folder.dir, deps.claudePid)
    deps.startSync(folder.repo, "claude")
  }
  if (waiting.length > 0) await saveTurnFolders(input.session_id, deps.claudePid, waiting, agents)
  else await forgetTurnFolders(input.session_id)
}

export async function handleHook(input: HookInput, deps: HookDeps): Promise<HookAnswer> {
  const session = input.session_id
  const here = await connectedFolder(input.cwd)

  switch (input.hook_event_name) {
    case "SessionStart": {
      // A long conversation being shortened can happen in the middle of a turn.
      // The rule was in the part that is gone now.
      if (input.source === "compact") return { person: null, claude: here ? CHECK_RULE : null }
      // Before the marks of a Claude Code that was killed are cleared away.
      const editor = here ? await whoEdited(here.dir) : "hand"
      if (here) await clearTurn(here.dir, session)
      await takeOverAgents(session, deps.claudePid)
      if (here) {
        deps.startSync(here.repo, editor)
      } else {
        // The other program looks for the project, so that Claude Code never waits for a server.
        const repo = await checkoutAround(input.cwd)
        if (repo && (await mayConnectByItself(repo))) deps.startSync(repo, "hand")
      }
      return { person: null, claude: here ? CHECK_RULE : null }
    }
    case "UserPromptSubmit": {
      // Folders from the last turn are still here when its agents are running.
      const folders = withFolder(await readTurnFolders(session), here)
      if (folders.length > 0) await saveTurnFolders(session, deps.claudePid, folders)
      const repo = here?.repo ?? (await checkoutAround(input.cwd))
      const notice = repo ? await takeNotice(repo) : null
      const message = here ? await startTurn(here, session, deps.claudePid) : null
      return {
        person: [notice, message].filter((line) => line !== null).join("\n") || null,
        // The repo connected by itself after this conversation began, so Claude doesn't know the rule yet.
        claude: here && notice !== null ? CHECK_RULE : null,
      }
    }
    case "SubagentStart":
      if (here && input.agent_id) await markAgent(deps.claudePid, input.agent_id, here.repo)
      return NOTHING
    case "SubagentStop":
      if (input.agent_id) await clearAgent(deps.claudePid, input.agent_id)
      return NOTHING
    case "Stop":
    case "StopFailure":
    case "Interrupt":
      await endTurn(input, deps, withFolder(await readTurnFolders(session), here))
      return NOTHING
    case "SessionEnd": {
      // Claude Code itself goes on, and so do the agents. Their work goes up when they end.
      if (LEAVING.has(input.reason ?? "") && (await hasAgents(session))) return NOTHING
      // Also runs when nothing is going on, as when the desktop app puts a session away.
      const folders = await readTurnFolders(session)
      if (folders.length > 0) await endTurn(input, deps, withFolder(folders, here))
      return NOTHING
    }
    default:
      return NOTHING
  }
}

async function startTurn({ repo, dir }: TurnFolder, session: string, claudePid: number): Promise<string | null> {
  const editor = await whoEdited(dir)
  const others = await anyTurnActive(dir)
  const checkout = await readCheckoutState(repo)
  const link = checkout.ready ? await readBranchLink(repo, checkout.branch) : null
  await setTurn(dir, session, claudePid, true)
  const last = await readLast(dir)
  // With another session at work, the changes since the last entry are not only the user's.
  // After a refusal, everything goes up as one entry, so this doesn't add one.
  if (link && !link.renamed && !others && last?.outcome.state !== "refused") {
    // If this fails, the sync at the end of the turn fails the same way and says so.
    // A message sent while Claude worked comes right after the turn, before that turn's sync.
    const ended = await readEnded(dir)
    await takeSnapshot(repo, link.link.versionId, ended ? "claude" : editor, ended)
      .then(() => clearEnded(dir, ended))
      .catch(() => undefined)
  }
  if (!last) return null
  let next = last
  let message = messageFor(last)
  if (last.outcome.state === "synced") {
    // Sync works, so this only names files that were left out. Once is enough, until the list changes.
    if (message === (last.shown ?? null)) message = null
    else next = { ...next, shown: message ?? undefined }
  }
  let warning: string | null = null
  const { here } = last
  // Only about the branch that is checked out now. Once is enough, until another person starts.
  if (here && checkout.ready && here.version === link?.link.versionId && here.others.some((other) => !here.shown.includes(other.version))) {
    warning = alsoWorkingMessage(here.others, checkout.branch)
    next = { ...next, here: { ...here, shown: here.others.map((other) => other.version) } }
  }
  if (next !== last) await writeLast(dir, next)
  return [message, warning, await newAddressLine(repo, last)].filter((line) => line !== null).join("\n") || null
}

/** Where the branch opens in Desde, the first time it went up. Null after that, and while it did not go up. */
export async function newAddressLine(repo: string, last: LastSync): Promise<string | null> {
  const address = last.outcome.state === "synced" ? last.here?.address : undefined
  return address && (await isNewAddress(repo, address.branch, address.url)) ? addressMessage(address) : null
}

export function startDetachedSync(script: string): HookDeps["startSync"] {
  return (repo, kind) => {
    spawn(process.execPath, [script, "worker", kind], { cwd: repo, detached: true, stdio: "ignore" })
      // The folder can go between the check and this line. A hook must not fail over it.
      .on("error", () => undefined)
      .unref()
  }
}
