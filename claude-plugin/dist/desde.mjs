// src/sync/cli.ts
import { fileURLToPath } from "node:url";

// src/lib/sync-problem.ts
var GIT_STEPS = {
  rebase: "A rebase",
  merge: "A merge",
  "cherry-pick": "A cherry-pick",
  revert: "A revert",
  bisect: "A bisect"
};
var TOO_LARGE = /exceeds maximum allowed size|HTTP 413/;
function syncProblemText({ state, files, detail }, place) {
  const onPage = place === "page";
  const shows = onPage ? "This page" : "Desde";
  const inClaude = onPage ? "in Claude Code on that computer" : "in Claude Code here";
  const reason = detail.trim() === "" ? "" : ` The reason: ${detail.trim().replace(/\.$/, "")}.`;
  const mayMiss = `${shows} may not show your latest work.`;
  switch (state) {
    case "conflict": {
      const [file] = files;
      const isOne = files.length === 1;
      const change = isOne ? "change" : "changes";
      const what = isOne ? `The same part of \`${file}\` was` : `The same parts of ${files.length} files were`;
      const other = onPage ? `The computer with the other ${change} has stopped syncing.` : `This computer has the other ${change}, and has stopped syncing.`;
      return {
        heading: "Sync conflict",
        text: `${what} changed on two of your computers. ${shows} shows the ${change} that arrived first. ${other}`,
        files: isOne ? [] : files,
        fix: `To fix it, run \`/desde:sync\` ${inClaude}, and choose what to keep.`
      };
    }
    case "needs-choice":
      return {
        heading: "Choose what to keep",
        text: `${onPage ? "One of your computers" : "This computer"} has other files than Desde for this branch. Nothing was changed.`,
        files: [],
        fix: `Run \`/desde:sync\` ${inClaude} to choose.`
      };
    case "paused": {
      const heading = "Sync is paused";
      if (detail === "no-branch") {
        return { heading, text: "No branch is checked out.", files: [], fix: "Switch to a branch. Your work syncs again after Claude's next turn." };
      }
      if (detail === "no-commits") {
        return { heading, text: "This repo has no commits yet.", files: [], fix: "Make the first commit. Your work syncs after Claude's next turn." };
      }
      return {
        heading,
        text: onPage ? "A git step on your computer isn't finished, such as a merge or a rebase." : `${GIT_STEPS[detail] ?? "A git step"} on this computer isn't finished.`,
        files: [],
        fix: `Finish it ${onPage ? "there" : "here"}. Your work syncs again after Claude's next turn.`
      };
    }
    case "refused": {
      const text = onPage ? "Desde didn't accept the last changes from one of your computers, so this page doesn't show them." : "Desde didn't accept the last changes from this computer, so it doesn't show them.";
      if (TOO_LARGE.test(detail)) {
        return {
          heading: "Changes too large to sync",
          text: `${text} One sync can send up to 200 MB, and some servers allow less.`,
          files: [],
          fix: `Remove large new files from the repo's folder${onPage ? " on that computer" : ""}. The rest syncs after Claude's next turn.`
        };
      }
      return {
        heading: "Changes not accepted",
        text: onPage ? text : `${text}${reason}`,
        files: [],
        fix: onPage ? `Run \`/desde:sync\` ${inClaude}. It tries again, and says why if it fails.` : "Once that is solved, your work syncs after Claude's next turn."
      };
    }
    case "busy":
      return {
        heading: "Sync didn't finish",
        text: `Files kept changing while ${onPage ? "one of your computers" : "this computer"} was syncing. ${mayMiss}`,
        files: [],
        fix: `It tries again after Claude's next turn. To try now, run \`/desde:sync\` ${inClaude}.`
      };
    default:
      return {
        heading: "Sync failed",
        text: `Something went wrong while ${onPage ? "one of your computers" : "this computer"} was syncing. ${mayMiss}${onPage ? "" : reason}`,
        files: [],
        fix: onPage ? `Run \`/desde:sync\` ${inClaude}. It tries again, and says why if it fails.` : `Run \`/desde:sync\` ${inClaude} to try again.`
      };
  }
}

// src/sync/agents.ts
import { mkdir as mkdir2, readdir as readdir2, rm as rm2 } from "node:fs/promises";
import { join as join2 } from "node:path";

// src/sync/state.ts
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// src/sync/git.ts
import { spawn } from "node:child_process";
function tryGit(cwd, args, opts = {}) {
  return new Promise((resolve4, reject) => {
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      // OPTIONAL_LOCKS=0 stops `git status` from rewriting the user's index.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...opts.env },
      stdio: ["pipe", "pipe", "pipe"]
    });
    const out = [];
    const err = [];
    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.on("error", reject);
    child.on(
      "close",
      (code) => resolve4({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8")
      })
    );
    child.stdin.on("error", () => void 0);
    child.stdin.end(opts.input ?? "");
  });
}
var GitError = class extends Error {
  constructor(args, result) {
    super(`git ${args[0] ?? ""} failed (${result.code}): ${result.stderr.trim()}`);
    this.args = args;
    this.result = result;
    this.name = "GitError";
  }
};
async function git(cwd, args, opts = {}) {
  const result = await tryGit(cwd, args, opts);
  if (result.code !== 0) throw new GitError(args, result);
  return result.stdout.replace(/\n$/, "");
}
async function readRef(cwd, ref, opts) {
  const result = await tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], opts);
  return result.code === 0 ? result.stdout.trim() : null;
}
async function treeOf(cwd, commit) {
  return git(cwd, ["rev-parse", `${commit}^{tree}`]);
}
function splitNul(text) {
  return text.split("\0").filter((part) => part !== "");
}

// src/sync/state.ts
var stateFolder = async (repo) => resolve(repo, await git(repo, ["rev-parse", "--git-dir"]), "desde");
async function stateDir(repo) {
  const dir = await stateFolder(repo);
  await mkdir(join(dir, "turns"), { recursive: true });
  return dir;
}
var userDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "desde");
async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}
async function writeJson(file, value) {
  const next = `${file}.${process.pid}`;
  await writeFile(next, JSON.stringify(value));
  await rename(next, file);
}
function startedAt(pid) {
  return new Promise((done) => {
    execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { env: { ...process.env, LC_ALL: "C" } },
      (error, out) => done(error ? null : out.trim() || null)
    );
  });
}
var exists = (file) => readFile(file).then(() => true, () => false);
var ownerOf = async (pid) => ({ pid, started: await startedAt(pid) });
var alive = async (owner) => owner !== null && owner.started !== null && await startedAt(owner.pid) === owner.started;
var turnFile = (dir, session) => join(dir, "turns", `${session.replace(/[^A-Za-z0-9-]/g, "")}.json`);
var readTurn = (dir, session) => readJson(turnFile(dir, session));
async function setTurn(dir, session, pid, running, agents = 0, from) {
  const before = from ?? await readTurn(dir, session);
  await writeJson(turnFile(dir, session), { ...before, ...await ownerOf(pid), id: before?.id ?? randomUUID(), running, agents });
}
async function markShared(dir, session) {
  const turn = await readTurn(dir, session);
  if (turn) await writeJson(turnFile(dir, session), { ...turn, isShared: true });
}
async function countCheck(dir, session) {
  const turn = await readTurn(dir, session);
  if (turn) await writeJson(turnFile(dir, session), { ...turn, checks: (turn.checks ?? 0) + 1 });
}
var isInTurn = async (dir, session) => (await readTurn(dir, session))?.running === true;
var clearTurn = (dir, session) => rm(turnFile(dir, session), { force: true });
async function anyTurnActive(dir) {
  for (const name of await readdir(join(dir, "turns"))) {
    if (!name.endsWith(".json")) continue;
    const file = join(dir, "turns", name);
    const turn = await readJson(file);
    if (!await alive(turn)) await rm(file, { force: true });
    else if (turn && (turn.running || turn.agents > 0)) return true;
  }
  return false;
}
async function countActiveTurns(dir) {
  let count = 0;
  for (const name of await readdir(join(dir, "turns")).catch(() => [])) {
    const turn = await readJson(join(dir, "turns", name));
    if (turn && (turn.running || turn.agents > 0) && await alive(turn)) count++;
  }
  return count;
}
async function isOtherTurnActive(dir, session) {
  const own = session === void 0 ? null : await readTurn(dir, session);
  const isOwnCounted = session === void 0 || own !== null && (own.running || own.agents > 0);
  return await countActiveTurns(dir) > (isOwnCounted ? 1 : 0);
}
var endedFile = (dir) => join(dir, "ended.json");
var readEnded = (dir) => readJson(endedFile(dir));
var isOfAnother = (ended, session, turn) => ended !== null && ended.session !== session && ended.turn !== turn;
async function writeEnded(dir, turn) {
  const [before, mark] = [await readEnded(dir), await readTurn(dir, turn.session)];
  const isShared = isOfAnother(before, turn.session, mark?.id) || mark?.isShared === true;
  await writeJson(endedFile(dir), { ...turn, id: randomUUID(), turn: mark?.id ?? randomUUID(), ...isShared ? { said: null, stopped: false } : {} });
}
async function clearEnded(dir, turn) {
  if (turn !== null && (await readEnded(dir))?.id === turn.id) await rm(endedFile(dir), { force: true });
}
var unsureFile = (dir, pid) => join(dir, "unsure", `${pid}.json`);
async function markUnsure(dir, pid) {
  await mkdir(join(dir, "unsure"), { recursive: true });
  await writeJson(unsureFile(dir, pid), await ownerOf(pid));
}
var clearUnsure = (dir, pid) => rm(unsureFile(dir, pid), { force: true });
async function whoEdited(dir) {
  let isUnsure = false;
  for (const folder2 of ["turns", "unsure"]) {
    for (const name of await readdir(join(dir, folder2)).catch(() => [])) {
      if (!name.endsWith(".json")) continue;
      const file = join(dir, folder2, name);
      const mark = await readJson(file);
      const isAlive = await alive(mark);
      if (!isAlive) await rm(file, { force: true });
      if (folder2 === "unsure" || !isAlive && (mark?.running || (mark?.agents ?? 0) > 0)) isUnsure = true;
    }
  }
  return isUnsure ? "hand-or-claude" : "hand";
}
var isSyncing = async (dir) => alive(await readJson(join(dir, "lock.json")));
async function withSyncLock(dir, work) {
  const lock = join(dir, "lock.json");
  const again = join(dir, "again");
  for (let attempt2 = 0; attempt2 < 20; attempt2++) {
    await writeFile(again, "");
    try {
      await writeFile(lock, JSON.stringify(await ownerOf(process.pid)), { flag: "wx" });
    } catch {
      const owner = await readJson(lock);
      if (await alive(owner)) return null;
      await new Promise((done) => setTimeout(done, 100));
      const second = await readJson(lock);
      if (!await alive(second) && second?.pid === owner?.pid) await rm(lock, { force: true });
      continue;
    }
    let result;
    try {
      do {
        await rm(again, { force: true });
        result = await work();
      } while (await exists(again));
    } finally {
      await rm(lock, { force: true });
    }
    if (!await exists(again)) return result;
  }
  return null;
}
var NOTICE = "notice.json";
var writeNotice = async (repo, line) => writeJson(join(await stateDir(repo), NOTICE), line);
async function takeNotice(repo) {
  const file = join(await stateFolder(repo), NOTICE);
  const line = await readJson(file);
  if (line !== null) await rm(file, { force: true });
  return line;
}
var readLast = (dir) => readJson(join(dir, "last.json"));
var writeLast = (dir, last) => writeJson(join(dir, "last.json"), last);

// src/sync/agents.ts
var folder = () => join2(userDir(), "agents");
var nameOf = (pid, id) => `${pid}-${id.replace(/[^A-Za-z0-9-]/g, "")}.json`;
var namesOf = async (pid) => (await readdir2(folder()).catch(() => [])).filter((name) => name.startsWith(`${pid}-`) && name.endsWith(".json"));
async function markAgent(pid, id, repo) {
  await mkdir2(folder(), { recursive: true, mode: 448 });
  await writeJson(join2(folder(), nameOf(pid, id)), { ...await ownerOf(pid), repo });
}
var clearAgent = (pid, id) => rm2(join2(folder(), nameOf(pid, id)), { force: true });
async function keepAgents(pid, ids) {
  const known = new Set(await namesOf(pid));
  for (const id of ids) if (!known.delete(nameOf(pid, id))) await markAgent(pid, id, null);
  for (const name of known) await rm2(join2(folder(), name), { force: true });
}
async function hasAgentIn(repo, pid) {
  for (const name of await namesOf(pid)) {
    const file = join2(folder(), name);
    const agent = await readJson(file);
    if (!agent || !await alive(agent)) await rm2(file, { force: true });
    else if (agent.repo === null || agent.repo === repo) return true;
  }
  return false;
}

// src/sync/link.ts
import { randomBytes } from "node:crypto";
async function setting(repo, name) {
  const got = await tryGit(repo, ["config", "--local", "--get", name]);
  return got.code === 0 ? got.stdout.trim() : null;
}
async function saveSetting(repo, name, value) {
  const args = value === null ? ["config", "--local", "--unset-all", name] : ["config", "--local", name, value];
  const until = Date.now() + 5e3;
  for (; ; ) {
    const saved = await tryGit(repo, args);
    if (saved.code === 0 || value === null && saved.code === 5) return;
    if (!saved.stderr.includes("could not lock config file") || Date.now() > until) throw new GitError(args, saved);
    await new Promise((done) => setTimeout(done, 10 + Math.random() * 40));
  }
}
async function readRepoLink(repo) {
  const [server, projectId] = await Promise.all([setting(repo, "desde.server"), setting(repo, "desde.project")]);
  return server && projectId ? { server, projectId } : null;
}
async function writeRepoLink(repo, link) {
  await saveSetting(repo, "desde.server", link.server);
  await saveSetting(repo, "desde.project", link.projectId);
  await saveSetting(repo, "desde.by-itself", null);
}
async function cloneId(repo) {
  const known = await setting(repo, "desde.clone");
  if (known) return known;
  const made = randomBytes(12).toString("base64url");
  await saveSetting(repo, "desde.clone", made);
  return made;
}
async function readByItself(repo) {
  const saved = await setting(repo, "desde.by-itself");
  return saved === "off" || saved === "asked" ? saved : null;
}
var writeAsked = (repo) => saveSetting(repo, "desde.by-itself", "asked");
async function removeRepoLink(repo) {
  await saveSetting(repo, "desde.by-itself", "off");
  await saveSetting(repo, "desde.server", null);
  await saveSetting(repo, "desde.project", null);
}
async function readBranchLink(repo, branch) {
  const [projectId, versionId, ref, name] = await Promise.all(
    ["project", "version", "ref", "name"].map((key) => setting(repo, `branch.${branch}.desde-${key}`))
  );
  if (!projectId || !versionId || !ref) return null;
  const link = { projectId, versionId, ref };
  if (!name || name === branch) return { link, renamed: false };
  return await setting(repo, `branch.${name}.desde-version`) === versionId ? null : { link, renamed: true };
}
async function isNewAddress(repo, branch, url) {
  if (await setting(repo, `branch.${branch}.desde-version`) === null) return false;
  const name = `branch.${branch}.desde-told`;
  if (await setting(repo, name) === url) return false;
  await saveSetting(repo, name, url);
  return true;
}
async function writeBranchLink(repo, branch, link) {
  const values = { project: link.projectId, version: link.versionId, ref: link.ref, name: branch };
  for (const [key, value] of Object.entries(values)) {
    await saveSetting(repo, `branch.${branch}.desde-${key}`, value);
  }
}

// src/sync/messages.ts
var list = (files) => files.length <= 5 ? files.join(", ") : `${files.slice(0, 5).join(", ")} and ${files.length - 5} more`;
var PAUSED = {
  "no-branch": "no branch is checked out",
  "no-commits": "this repo has no commits yet",
  rebase: "a rebase is half done",
  merge: "a merge is half done",
  "cherry-pick": "a cherry-pick is half done",
  revert: "a revert is half done",
  bisect: "a bisect is running"
};
var CHECK_RULE = [
  "This repo is connected to Desde, which runs the work as a page people can open. Work syncs there by itself after each turn. Nobody has to run a command for that.",
  "When you changed something that shows on a page, and you have a browser, look at it in Desde before you finish: run /desde:check and do what it says. Look once, and once more if you fixed something. Then finish, and say in one or two sentences what you checked and what is still wrong.",
  "When nothing you changed shows on a page, don't check, and don't mention it. Without a browser, don't check, and say in one sentence that you didn't look at the page. While one of your agents is working in this folder, don't check, and say so.",
  "If the browser isn't signed in to Desde, ask the person to sign in there, and finish. Never sign in for them."
].join("\n");
var SKIPPED = { env: ".env files stay on this laptop", "too-large": "over 50 MB", submodule: "a submodule" };
function crashMessage(detail) {
  return `Desde: sync failed on this computer. ${detail.trim()}`;
}
function alsoWorkingMessage(others, branch) {
  const names = new Intl.ListFormat("en-US").format(others.map((other) => other.name));
  const newest = Math.max(...others.map((other) => Date.parse(other.changedAt)));
  const day = new Date(newest).toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const working = `${names} ${others.length === 1 ? "is" : "are"} also working on ${branch} (last change ${day}).`;
  return `Desde: ${working} You can go on, or make your own branch to keep the work apart.`;
}
var addressMessage = ({ branch, url }) => `Desde: ${branch} is at ${url}`;
function messageFor(last) {
  const { outcome } = last;
  switch (outcome.state) {
    case "synced": {
      const parts = [];
      if (last.packages.length > 0) parts.push(`${list(last.packages)} changed in Desde. Install your packages again.`);
      if (outcome.skipped.length > 0) {
        parts.push(`Not sent to Desde: ${list(outcome.skipped.map((s) => `${s.path} (${SKIPPED[s.reason]})`))}.`);
      }
      return parts.length > 0 ? `Desde: ${parts.join(" ")}` : null;
    }
    case "waiting":
    case "newer":
      return null;
    case "conflict":
      return `Desde: sync is paused. ${list(outcome.files)} changed here and in Desde in the same place. Run /desde:sync to choose what to keep.`;
    case "needs-choice":
      return "Desde: there is older work for this branch, and nothing was changed. Run /desde:sync to choose what to keep.";
    case "paused":
      return `Desde: sync is paused because ${PAUSED[outcome.reason]}.`;
    case "offline":
      return "Desde: couldn't connect. Your changes will sync later.";
    case "refused":
      return `Desde: the changes were not accepted. ${outcome.detail}`;
    case "busy":
      return "Desde: this version kept changing. The next sync tries again.";
    case "crashed":
      return crashMessage(outcome.detail);
    case "not-connected":
      return "Desde: this repo isn't connected. Run /desde:connect.";
    case "signed-out":
      return "Desde: this laptop is signed out. Run /desde:connect.";
  }
}

// src/sync/checkout-state.ts
import { existsSync } from "node:fs";
import { resolve as resolve2 } from "node:path";
var HALF_DONE = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"]
];
async function readCheckoutState(repo) {
  const gitDir = resolve2(repo, await git(repo, ["rev-parse", "--git-dir"]));
  for (const [file, reason] of HALF_DONE) {
    if (existsSync(resolve2(gitDir, file))) return { ready: false, reason };
  }
  const branch = await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (branch.code !== 0) return { ready: false, reason: "no-branch" };
  const head = await readRef(repo, "HEAD");
  if (head === null) return { ready: false, reason: "no-commits" };
  return { ready: true, branch: branch.stdout.trim(), head };
}

// src/sync/connect.ts
import { spawn as spawn2 } from "node:child_process";
import { createHash, randomBytes as randomBytes2 } from "node:crypto";
import { createServer } from "node:http";
import { homedir as homedir2, hostname } from "node:os";

// src/sync/repo-address.ts
function parseRepoRemote(remoteUrl) {
  const trimmed = remoteUrl.trim();
  if (trimmed === "") return null;
  const match = trimmed.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?\/?$/);
  if (!match) return null;
  const [, owner, name] = match;
  if (!owner || !name) return null;
  return { owner, name };
}
async function repoAddress(repo) {
  const origin = await tryGit(repo, ["remote", "get-url", "origin"]);
  return origin.code === 0 ? parseRepoRemote(origin.stdout) : null;
}

// src/sync/server-api.ts
import { chmod, mkdir as mkdir3, readFile as readFile2, rename as rename2, writeFile as writeFile2 } from "node:fs/promises";
import { dirname, join as join3 } from "node:path";
var connectionsFile = () => join3(userDir(), "connections.json");
async function readConnections() {
  try {
    return JSON.parse(await readFile2(connectionsFile(), "utf8"));
  } catch {
    return {};
  }
}
async function readToken(server) {
  return (await readConnections())[server]?.token ?? null;
}
var signedInServers = async () => Object.keys(await readConnections());
async function saveToken(server, token) {
  const file = connectionsFile();
  const all = { ...await readConnections(), [server]: { token } };
  await mkdir3(dirname(file), { recursive: true, mode: 448 });
  const next = `${file}.${process.pid}`;
  await writeFile2(next, JSON.stringify(all, null, 2), { mode: 384 });
  await chmod(next, 384);
  await rename2(next, file);
}
var ServerError = class extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
};
async function callServer(server, method, path, body, token) {
  let answer;
  try {
    answer = await fetch(`${server}/api/v1${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(3e4),
      headers: { "content-type": "application/json", ...token ? { authorization: `Bearer ${token}` } : {} },
      body: JSON.stringify(body)
    });
  } catch (error) {
    const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    throw new ServerError(`No answer from ${server}. ${reason instanceof Error ? reason.message : String(reason)}`, null);
  }
  const text = await answer.text();
  if (answer.ok) return text ? JSON.parse(text) : void 0;
  let message = `Desde answered ${answer.status}`;
  try {
    message = JSON.parse(text).error ?? message;
  } catch {
  }
  throw new ServerError(message, answer.status);
}
async function listProjects(server, token) {
  return (await callServer(server, "GET", "/sync/projects", void 0, token)).projects;
}
async function openVersion(server, token, projectId, branch) {
  const { id, ref } = await callServer(server, "POST", "/sync/versions", { projectId, branch }, token);
  return { projectId, versionId: id, ref };
}
function renameVersion(server, token, id, branch) {
  return callServer(server, "PUT", `/sync/versions/${id}/branch`, { branch }, token);
}
function tellCheckout(server, token, id, left, prototype = false) {
  return callServer(server, "PUT", `/sync/versions/${id}/checkout`, { left, ...prototype ? { prototype } : {} }, token);
}
function problemOf(outcome) {
  switch (outcome.state) {
    case "conflict":
    case "needs-choice":
      return { state: outcome.state, files: outcome.files, detail: "" };
    case "paused":
      return { state: "paused", files: [], detail: outcome.reason };
    case "refused":
      return { state: "refused", files: [], detail: outcome.detail };
    case "busy":
      return { state: "busy", files: [], detail: "" };
    case "crashed":
      return { state: "crashed", files: [], detail: "" };
    default:
      return null;
  }
}
function reportProblem(server, token, id, clone, outcome) {
  return callServer(server, "PUT", `/sync/versions/${id}/problem`, { clone, problem: problemOf(outcome) }, token);
}

// src/sync/connect.ts
var WAIT_MS = 5 * 6e4;
function openInBrowser(url) {
  if (process.env.BROWSER === "none") return;
  const [command, args] = process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn2(command, args, { detached: true, stdio: "ignore" }).on("error", () => void 0).unref();
}
function serverOrigin(text) {
  const url = new URL(/^https?:\/\//.test(text) ? text : `https://${text}`);
  return url.origin;
}
var NEEDED = { git: [2, 38], Node: [20, 0] };
function tooOld(gitVersion, nodeVersion) {
  for (const [name, text] of [["git", gitVersion], ["Node", nodeVersion]]) {
    const [major = 0, minor = 0] = text.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10));
    const [needMajor, needMinor] = NEEDED[name];
    if (major > needMajor || major === needMajor && minor >= needMinor) continue;
    const needed = needMinor === 0 ? String(needMajor) : `${needMajor}.${needMinor}`;
    return `Desde needs ${name} ${needed} or newer. This computer has ${text}. Update ${name}, then run /desde:connect again.`;
  }
  return null;
}
async function signIn(server, open) {
  const state = randomBytes2(16).toString("base64url");
  const verifier = randomBytes2(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const answers = createServer();
  await new Promise((done) => answers.listen(0, "127.0.0.1", done));
  const { port } = answers.address();
  let timer;
  try {
    const code = new Promise((resolve4, reject) => {
      timer = setTimeout(() => reject(new Error("Nobody approved in the browser. Run /desde:connect again.")), WAIT_MS);
      answers.on("request", (req, res) => {
        const asked = req.url ?? "";
        const url = URL.canParse(asked, "http://127.0.0.1") ? new URL(asked, "http://127.0.0.1") : null;
        if (url?.pathname !== "/connected" || url.searchParams.get("state") !== state) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
        res.end("<!doctype html><title>Signed in</title><p>Signed in. You can close this tab and go back to Claude Code.</p>");
        resolve4(url.searchParams.get("code") ?? "");
      });
    });
    const device = hostname().split(".")[0] ?? "";
    const page = `${server}/connect?${new URLSearchParams({ challenge, state, port: String(port), device })}`;
    console.log(`Approve in the browser: ${page}`);
    open(page);
    const { token } = await callServer(server, "POST", "/connect/token", { code: await code, verifier }, null);
    await saveToken(server, token);
    return token;
  } finally {
    clearTimeout(timer);
    answers.close();
  }
}
async function matching(repo, server, token) {
  const projects = await listProjects(server, token);
  const address = await repoAddress(repo);
  const same = (a, b) => a.toLowerCase() === b?.toLowerCase();
  return projects.filter((project) => same(project.owner, address?.owner) && same(project.repo, address?.name));
}
async function chooseServer(repo, asked) {
  if (asked) return serverOrigin(asked);
  const linked = repo ? await readRepoLink(repo) : null;
  if (linked) return linked.server;
  const [first, ...more] = await signedInServers();
  if (!first) throw new Error("Say which address: /desde:connect https://desde.example.com");
  if (more.length > 0) {
    const each = [first, ...more].map((server) => `/desde:connect ${server}`);
    throw new Error(`This laptop uses more than one Desde. Say which: ${each.join(" or ")}`);
  }
  return first;
}
async function connect(opts) {
  const { repo } = opts;
  const old = tooOld((await git(repo ?? homedir2(), ["--version"])).replace(/^git version /, ""), process.versions.node);
  if (old) throw new Error(old);
  const server = await chooseServer(repo, opts.server);
  let token = await readToken(server);
  if (token) {
    const works = await listProjects(server, token).then(() => true, (error) => {
      if (error instanceof ServerError && error.status === 401) return false;
      throw error;
    });
    if (!works) token = null;
  }
  const signedIn = token === null;
  token ??= await signIn(server, opts.open ?? openInBrowser);
  if (!repo) return { state: "signed-in" };
  const found = await matching(repo, server, token);
  const before = await readRepoLink(repo);
  const wanted = opts.projectId ?? (signedIn && before?.server === server ? before.projectId : void 0);
  const chosen = found.find((project) => project.id === wanted) ?? (found.length === 1 ? found[0] : void 0);
  if (opts.projectId && chosen?.id !== opts.projectId) throw new Error("That project doesn't use this repo.");
  if (chosen) {
    await writeRepoLink(repo, { server, projectId: chosen.id });
    return { state: "connected", name: chosen.name };
  }
  if (found.length > 1) return { state: "choose-project", projects: found.map(({ id, name }) => ({ id, name })) };
  const address = await repoAddress(repo);
  return { state: "no-project", address: address && `${address.owner}/${address.name}` };
}
async function mayConnectByItself(repo) {
  return (await signedInServers()).length > 0 && await readRepoLink(repo) === null && await readByItself(repo) !== "off" && await repoAddress(repo) !== null;
}
async function connectByItself(repo) {
  if (!await mayConnectByItself(repo)) return;
  const found = await Promise.all(
    (await signedInServers()).map(async (server) => {
      const token = await readToken(server);
      const projects = token ? await matching(repo, server, token).catch(() => []) : [];
      return projects.map((project) => ({ server, project }));
    })
  );
  const [first, ...more] = found.flat();
  if (!first) return;
  if (more.length > 0) {
    if (await readByItself(repo) === "asked") return;
    await writeAsked(repo);
    await writeNotice(repo, "Desde: several projects use this repo. Run /desde:connect to choose one.");
    return;
  }
  await writeRepoLink(repo, { server: first.server, projectId: first.project.id });
  await writeNotice(repo, `Desde: connected to ${first.project.name}.`);
}
var disconnect = (repo) => removeRepoLink(repo);

// src/sync/snapshot.ts
import { copyFile, mkdtemp, rm as rm3, stat, utimes } from "node:fs/promises";
import { basename, join as join4, resolve as resolve3 } from "node:path";
var MAX_FILE_BYTES = 50 * 1024 * 1024;
var localRef = (versionId) => `refs/desde/local/${versionId}`;
var sharedRef = (versionId) => `refs/desde/shared/${versionId}`;
var IDENTITY = {
  GIT_AUTHOR_NAME: "Desde",
  GIT_AUTHOR_EMAIL: "sync@desde.invalid",
  GIT_COMMITTER_NAME: "Desde",
  GIT_COMMITTER_EMAIL: "sync@desde.invalid"
};
function isEnvFile(path) {
  return /^\.env(\..+)?$/.test(basename(path));
}
async function findSkipped(repo) {
  const status = splitNul(
    await git(repo, ["status", "--porcelain=v1", "-z", "-uall", "--no-renames", "--ignored=matching"])
  );
  const committed = new Set(splitNul(await git(repo, ["ls-tree", "-r", "-z", "--name-only", "HEAD"])));
  const skipped = [];
  for (const line of status) {
    const code = line.slice(0, 2);
    const path = line.slice(3);
    if (isEnvFile(path)) {
      if (!committed.has(path)) skipped.push({ path, reason: "env" });
      continue;
    }
    if (code === "!!") continue;
    if (path.endsWith("/")) {
      skipped.push({ path, reason: "submodule" });
      continue;
    }
    const info = await stat(join4(repo, path)).catch(() => null);
    if (info?.isFile() && info.size > MAX_FILE_BYTES) skipped.push({ path, reason: "too-large" });
  }
  const staged = splitNul(await git(repo, ["ls-files", "-s", "-z"]));
  for (const entry of staged) {
    if (entry.startsWith("160000 ")) {
      skipped.push({ path: entry.slice(entry.indexOf("	") + 1), reason: "submodule" });
    }
  }
  return skipped;
}
async function withPrivateIndex(repo, fn) {
  const gitDir = resolve3(repo, await git(repo, ["rev-parse", "--git-dir"]));
  const dir = await mkdtemp(join4(gitDir, "desde-index-"));
  const index = join4(dir, "index");
  try {
    const original = await stat(join4(gitDir, "index")).catch(() => null);
    if (original) {
      await copyFile(join4(gitDir, "index"), index);
      const second = Math.floor(original.mtimeMs / 1e3);
      await utimes(index, second, second);
    }
    return await fn({ GIT_INDEX_FILE: index });
  } finally {
    await rm3(dir, { recursive: true, force: true });
  }
}
async function stageAll(repo, env, skipped) {
  const leaveOut = skipped.filter((file) => file.reason !== "env").map((file) => `:(exclude,literal)${file.path}`);
  await git(repo, ["add", "-A", "--", ".", ...leaveOut], { env });
  for (const file of skipped) {
    if (file.reason === "env") await tryGit(repo, ["update-index", "--force-remove", "--", file.path], { env });
  }
  return git(repo, ["write-tree"], { env });
}
async function minimalParents(repo, candidates) {
  const unique = [...new Set(candidates.filter((c) => c !== null))];
  const kept = [];
  for (const commit of unique) {
    let contained = false;
    for (const other of unique) {
      if (other === commit) continue;
      if ((await tryGit(repo, ["merge-base", "--is-ancestor", commit, other])).code === 0) contained = true;
    }
    if (!contained) kept.push(commit);
  }
  return kept;
}
async function commitTree(repo, tree, parents, kind, head, turn = null) {
  const id = turn?.turn ? `Desde-Turn: ${turn.turn}
` : "";
  const said = turn?.said ? `Desde-Said: ${encodeURIComponent(turn.said)}
` : "";
  const stopped = turn?.stopped ? "Desde-Stopped: yes\n" : "";
  const message = `Desde ${kind}

Desde-Entry: ${kind}
Desde-Head: ${head}
${id}${said}${stopped}`;
  return git(repo, ["commit-tree", tree, ...parents.flatMap((p) => ["-p", p])], {
    env: IDENTITY,
    input: message
  });
}
var ENTRIES_OF_A_TURN = 50;
async function hasNewWords(repo, last, turn) {
  if (!turn?.turn || !turn.said && !turn.stopped) return false;
  const format = ["Turn", "Said", "Stopped"].map((key) => `%(trailers:key=Desde-${key},valueonly,separator=)`).join("%x09");
  const log = await git(repo, ["log", "--first-parent", `--max-count=${ENTRIES_OF_A_TURN}`, `--format=${format}`, last]);
  const newest = log.split("\n").map((line) => line.split("	")).find(([id]) => id === turn.turn);
  return newest !== void 0 && (newest[1] !== encodeURIComponent(turn.said ?? "") || newest[2] !== (turn.stopped ? "yes" : ""));
}
async function takeSnapshot(repo, versionId, kind, turn = null) {
  for (; ; ) {
    const skipped = await findSkipped(repo);
    const tree = await withPrivateIndex(repo, (env) => stageAll(repo, env, skipped));
    const head = await git(repo, ["rev-parse", "HEAD"]);
    const last = await readRef(repo, localRef(versionId));
    if (last !== null && await treeOf(repo, last) === tree) {
      if ((await tryGit(repo, ["merge-base", "--is-ancestor", head, last])).code === 0) {
        const recorded = await git(repo, ["log", "-1", "--format=%(trailers:key=Desde-Head,valueonly)", last]);
        if (recorded.trim() === head && !await hasNewWords(repo, last, turn)) return { commit: last, tree, skipped };
      }
    }
    const parents = await minimalParents(repo, [last, await readRef(repo, sharedRef(versionId)), head]);
    const commit = await commitTree(repo, tree, parents, last === null && kind === "hand" ? "hand-or-claude" : kind, head, turn);
    const moved = await tryGit(repo, ["update-ref", localRef(versionId), commit, last ?? ""]);
    if (moved.code === 0) return { commit, tree, skipped };
  }
}

// src/sync/combine.ts
var IDENTITY2 = {
  GIT_AUTHOR_NAME: "Desde",
  GIT_AUTHOR_EMAIL: "sync@desde.invalid",
  GIT_COMMITTER_NAME: "Desde",
  GIT_COMMITTER_EMAIL: "sync@desde.invalid"
};
async function combineTrees(repo, base, ours, theirs, inConflicts) {
  const wrap = (tree2, parent) => git(repo, ["commit-tree", tree2, ...parent ? ["-p", parent] : []], { env: IDENTITY2, input: "combine\n" });
  const root = await wrap(base);
  const result = await tryGit(repo, [
    "merge-tree",
    "--write-tree",
    "--name-only",
    "--no-messages",
    "-z",
    await wrap(ours, root),
    await wrap(theirs, root)
  ]);
  const [tree = "", ...files] = splitNul(result.stdout);
  if (result.code === 0) return { ok: true, tree };
  if (result.code === 1) {
    const conflicts = [...new Set(files)];
    if (!inConflicts) return { ok: false, files: conflicts };
    return { ok: true, tree: await withFilesFrom(repo, tree, inConflicts === "ours" ? ours : theirs, conflicts) };
  }
  throw new Error(`git merge-tree failed: ${result.stderr.trim()}`);
}
async function withFilesFrom(repo, tree, source, files) {
  const kept = new Map(
    splitNul(await git(repo, ["ls-tree", "-r", "-z", source])).map((line) => {
      const [info = "", path = ""] = line.split("	");
      const [mode, , object] = info.split(" ");
      return [path, `${mode} ${object}`];
    })
  );
  return withPrivateIndex(repo, async (env) => {
    await git(repo, ["read-tree", tree], { env });
    const input = files.map((file) => `${kept.get(file) ?? `0 ${"0".repeat(40)}`}	${file}\0`).join("");
    await git(repo, ["update-index", "-z", "--index-info"], { env, input });
    return git(repo, ["write-tree"], { env });
  });
}

// src/sync/sync.ts
var MAX_TRIES = 3;
function remoteEnv(target) {
  if (target.authHeader === null) return {};
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: ${target.authHeader}`
  };
}
async function fetchServer(repo, target) {
  const env = remoteEnv(target);
  const list2 = await tryGit(repo, ["ls-remote", target.gitUrl, target.ref], { env });
  if (list2.code !== 0) return { ok: false, detail: list2.stderr.trim() };
  const commit = list2.stdout.split("	")[0]?.trim() ?? "";
  if (commit === "") return { ok: true, commit: null };
  if ((await tryGit(repo, ["cat-file", "-e", `${commit}^{commit}`])).code !== 0) {
    const got = await tryGit(repo, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", target.gitUrl, target.ref], { env });
    if (got.code !== 0) return { ok: false, detail: got.stderr.trim() };
  }
  return { ok: true, commit };
}
async function changedFiles(repo, from, to) {
  return splitNul(await git(repo, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", from, to]));
}
async function writeFiles(repo, from, to, skipped) {
  return withPrivateIndex(repo, async (env) => {
    if (await stageAll(repo, env, skipped) !== from) return false;
    return (await tryGit(repo, ["read-tree", "-m", "-u", from, to], { env })).code === 0;
  });
}
async function syncOnce(opts) {
  const { repo, target } = opts;
  const checkout = await readCheckoutState(repo);
  if (!checkout.ready) return { state: "paused", reason: checkout.reason };
  if (await opts.turnActive()) return { state: "waiting" };
  let { keep } = opts;
  for (let attempt2 = 0; attempt2 < MAX_TRIES; attempt2++) {
    const mine = await takeSnapshot(repo, target.versionId, opts.ended ? "claude" : opts.kind, opts.ended);
    await opts.onSaved?.();
    const fetched = await fetchServer(repo, target);
    if (!fetched.ok) return { state: "offline", detail: fetched.detail };
    const theirs = fetched.commit;
    const shared = await readRef(repo, sharedRef(target.versionId));
    let result = mine.commit;
    let written2 = [];
    if (theirs !== null && theirs !== shared) {
      const theirTree = await treeOf(repo, theirs);
      const differs = theirTree !== mine.tree;
      if (shared === null && differs && opts.choice === void 0 && opts.keep === void 0) {
        return { state: "needs-choice", files: await changedFiles(repo, mine.tree, theirTree) };
      }
      let tree = mine.tree;
      if (differs && opts.choice !== "keep-laptop") {
        const base = shared ?? await git(repo, ["merge-base", mine.commit, theirs]);
        const combined = await combineTrees(repo, await treeOf(repo, base), mine.tree, theirTree, keep && (keep === "laptop" ? "ours" : "theirs"));
        if (!combined.ok) return { state: "conflict", files: combined.files, theirs };
        tree = combined.tree;
      }
      if (tree !== mine.tree) {
        if (opts.sendOnly) return { state: "newer" };
        if (await opts.turnActive()) return { state: "waiting" };
        written2 = await changedFiles(repo, mine.tree, tree);
        if (!await writeFiles(repo, mine.tree, tree, mine.skipped)) {
          if (keep === "desde") keep = void 0;
          continue;
        }
      }
      const parents = await minimalParents(repo, [mine.commit, theirs]);
      result = parents.length === 1 && tree === await treeOf(repo, parents[0]) ? parents[0] : await commitTree(repo, tree, parents, "combined", checkout.head);
    }
    if (result !== theirs) {
      const push = await tryGit(repo, ["push", "--quiet", "--porcelain", target.gitUrl, `${result}:${target.ref}`], {
        env: remoteEnv(target)
      });
      if (push.code !== 0) {
        const now = await fetchServer(repo, target);
        if (!now.ok) return { state: "offline", detail: now.detail };
        if (now.commit !== theirs) continue;
        const back = shared === null ? ["-d", localRef(target.versionId)] : [localRef(target.versionId), shared];
        await tryGit(repo, ["update-ref", ...back, mine.commit]);
        return { state: "refused", detail: push.stderr.trim() || push.stdout.trim() };
      }
    }
    await git(repo, ["update-ref", sharedRef(target.versionId), result]);
    await tryGit(repo, ["update-ref", localRef(target.versionId), result, mine.commit]);
    return { state: "synced", commit: result, written: written2, sent: result !== theirs, skipped: mine.skipped };
  }
  return { state: "busy" };
}

// src/sync/turn-folders.ts
import { readdir as readdir3, mkdir as mkdir4, rm as rm4 } from "node:fs/promises";
import { join as join5 } from "node:path";
var read = (session) => readJson(turnFile(userDir(), session));
async function readTurnFolders(session) {
  return (await read(session))?.folders ?? [];
}
async function saveTurnFolders(session, pid, folders, agents = 0) {
  const dir = join5(userDir(), "turns");
  await mkdir4(dir, { recursive: true, mode: 448 });
  for (const name of await readdir3(dir)) {
    const file = join5(dir, name);
    if (name.endsWith(".json") && !await alive(await readJson(file))) await rm4(file, { force: true });
  }
  await writeJson(turnFile(userDir(), session), { ...await ownerOf(pid), folders, agents });
}
var forgetTurnFolders = (session) => rm4(turnFile(userDir(), session), { force: true });
function withFolder(folders, folder2) {
  return folder2 && !folders.some((known) => known.repo === folder2.repo) ? [...folders, folder2] : folders;
}
async function turnHere(folder2, session) {
  if (!session) return null;
  const known = await readTurn(folder2.dir, session);
  if (known?.running) return known;
  const saved = await read(session);
  if (!saved || saved.agents > 0 || !await alive(saved)) return null;
  await setTurn(folder2.dir, session, saved.pid, true);
  await saveTurnFolders(session, saved.pid, withFolder(saved.folders, folder2));
  return readTurn(folder2.dir, session);
}
var hasAgents = async (session) => ((await read(session))?.agents ?? 0) > 0;
async function takeOverAgents(session, pid) {
  const names = await readdir3(join5(userDir(), "turns")).catch(() => []);
  if (names.length === 0) return;
  const me = await ownerOf(pid);
  for (const name of names) {
    const before = name.replace(/\.json$/, "");
    const saved = await read(before);
    if (!saved || saved.agents === 0 || saved.pid !== me.pid || saved.started !== me.started) continue;
    await saveTurnFolders(session, pid, saved.folders, saved.agents);
    for (const { dir } of saved.folders) {
      await setTurn(dir, session, pid, false, saved.agents, await readTurn(dir, before)).catch(() => void 0);
      if (before !== session) await clearTurn(dir, before);
    }
    if (before !== session) await forgetTurnFolders(before);
  }
}

// src/sync/run-sync.ts
var PACKAGE_FILE = /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
var GATEWAY = /* @__PURE__ */ new Set([502, 503, 504]);
async function wordsInTurn(dir, turn, session) {
  const ended = await readEnded(dir);
  if (!turn || !session) return { words: ended, onSaved: () => clearEnded(dir, ended) };
  return {
    words: { turn: turn.id, said: null, stopped: false },
    onSaved: async () => {
      if (isOfAnother(ended, session, turn.id)) await markShared(dir, session);
      await clearEnded(dir, ended);
    }
  };
}
async function branchOf(repo) {
  return (await tryGit(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout.trim();
}
async function linkFor(repo, branch, server, projectId, token) {
  const known = await readBranchLink(repo, branch);
  if (known && known.link.projectId === projectId) {
    if (known.renamed) {
      await renameVersion(server, token, known.link.versionId, branch);
      await writeBranchLink(repo, branch, known.link);
    }
    return known.link;
  }
  const link = await openVersion(server, token, projectId, branch);
  await writeBranchLink(repo, branch, link);
  return link;
}
async function openAgain(repo, branch, server, projectId, token) {
  const projects = await matching(repo, server, token);
  if (!projects.some((project) => project.id === projectId)) {
    throw new ServerError("The project in Desde doesn't use this repo any more, or you can't open it.", 404);
  }
  await writeBranchLink(repo, branch, await openVersion(server, token, projectId, branch));
}
async function attempt(opts, dir, mayOpenAgain = true) {
  const { repo } = opts;
  const checkout = await readCheckoutState(repo);
  const branch = checkout.ready ? checkout.branch : await branchOf(repo);
  const link = await readRepoLink(repo);
  if (!link) return { branch, outcome: { state: "not-connected" } };
  const turnActive = async () => opts.sendOnly ? isOtherTurnActive(dir, opts.session) : opts.inTurn !== true && await anyTurnActive(dir);
  const token = await readToken(link.server);
  if (!token) {
    const known = checkout.ready ? await readBranchLink(repo, branch) : null;
    const ended = await readEnded(dir);
    if (known && ended && !await turnActive()) {
      await takeSnapshot(repo, known.link.versionId, "claude", ended);
      await clearEnded(dir, ended);
    }
    return { branch, outcome: { state: "signed-out" } };
  }
  let versionId = null;
  const report = async (id, outcome) => {
    if (opts.sendOnly && outcome.state !== "synced") return;
    await reportProblem(link.server, token, id, await cloneId(repo), outcome);
  };
  try {
    if (!checkout.ready) {
      const outcome2 = { state: "paused", reason: checkout.reason };
      const known = branch ? await readBranchLink(repo, branch) : null;
      if (known) await report(known.link.versionId, outcome2);
      return { branch, outcome: outcome2 };
    }
    if (await turnActive()) return { branch, outcome: { state: "waiting" } };
    versionId = (await readBranchLink(repo, branch))?.link.versionId ?? null;
    const version = await linkFor(repo, branch, link.server, link.projectId, token);
    versionId = version.versionId;
    const turn = opts.inTurn && opts.kind === "claude" ? await turnHere({ repo, dir }, opts.session) : null;
    const { words, onSaved } = await wordsInTurn(dir, turn, opts.session);
    const outcome = await syncOnce({
      repo,
      kind: opts.kind,
      ended: words,
      onSaved,
      choice: opts.choice,
      keep: opts.keep,
      sendOnly: opts.sendOnly,
      turnActive,
      target: {
        versionId: version.versionId,
        ref: version.ref,
        gitUrl: `${link.server}/git/${version.versionId}.git`,
        authHeader: `Bearer ${token}`
      }
    });
    if (outcome.state === "offline") {
      const isGone = await renameVersion(link.server, token, version.versionId, branch).then(
        () => false,
        (error) => {
          if (mayOpenAgain && error instanceof ServerError && error.status === 404) return true;
          throw error;
        }
      );
      if (isGone) {
        await openAgain(repo, branch, link.server, link.projectId, token);
        return attempt(opts, dir, false);
      }
    } else if (outcome.state !== "waiting" && (outcome.state === "synced" || !opts.sendOnly)) {
      await report(version.versionId, outcome).catch(() => void 0);
      const before = (await readLast(dir))?.here?.version ?? null;
      const left = before === version.versionId ? null : before;
      const answer = await tellCheckout(link.server, token, version.versionId, left, opts.sendOnly).catch(() => null);
      if (answer) {
        const { link: page, prototype } = answer;
        const address = page ? { address: { branch, url: `${link.server}${page}`, ...prototype === void 0 ? {} : { prototype } } } : {};
        return { branch, outcome, here: { version: version.versionId, others: answer.others, project: answer.project, ...address } };
      }
    }
    return { branch, outcome };
  } catch (error) {
    if (!(error instanceof ServerError)) {
      const outcome = { state: "crashed", detail: error instanceof Error ? error.message : String(error) };
      if (versionId) await report(versionId, outcome).catch(() => void 0);
      return { branch, outcome };
    }
    if (error.status === 401) return { branch, outcome: { state: "signed-out" } };
    const unanswered = error.status === null || GATEWAY.has(error.status);
    return { branch, outcome: { state: unanswered ? "offline" : "refused", detail: error.message } };
  }
}
async function runSync(opts) {
  const repo = await git(opts.repo, ["rev-parse", "--show-toplevel"]);
  if (!await readRepoLink(repo)) {
    return { branch: await branchOf(repo), outcome: { state: "not-connected" }, packages: [], at: (/* @__PURE__ */ new Date()).toISOString() };
  }
  const dir = await stateDir(repo);
  return withSyncLock(dir, async () => {
    const { branch, outcome, here: answer } = await attempt({ ...opts, repo }, dir);
    const before = await readLast(dir);
    if (opts.sendOnly && outcome.state !== "synced") return { branch, outcome, packages: [], at: (/* @__PURE__ */ new Date()).toISOString() };
    if (before && outcome.state === "waiting") return { ...before, branch, outcome };
    const packages = outcome.state === "synced" ? outcome.written.filter((file) => PACKAGE_FILE.test(file)) : [];
    const shown = (before?.here?.shown ?? []).filter((version) => answer?.others.some((other) => other.version === version));
    const here = answer ? { ...answer, shown } : before?.here;
    const last = {
      branch,
      outcome,
      packages,
      at: (/* @__PURE__ */ new Date()).toISOString(),
      ...before?.shown ? { shown: before.shown } : {},
      ...here ? { here } : {}
    };
    await writeLast(dir, last);
    return last;
  });
}

// src/sync/status.ts
async function changedSince(repo, versionId) {
  const shared = await readRef(repo, sharedRef(versionId));
  if (shared === null) return null;
  const neverSent = new Set((await findSkipped(repo)).map((file) => file.path));
  return withPrivateIndex(repo, async (env) => {
    await git(repo, ["read-tree", "--reset", shared], { env });
    const changed = await git(repo, ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z"], { env });
    const added = await git(repo, ["ls-files", "--others", "--exclude-standard", "-z"], { env });
    return [...splitNul(changed), ...splitNul(added)].filter((file) => !neverSent.has(file)).length;
  });
}
function when(iso, now) {
  const at = new Date(iso);
  const time = `at ${at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  if (at.toDateString() === now.toDateString()) return time;
  return `on ${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })} ${time}`;
}
var SIGNED_OUT = {
  heading: "Signed out",
  text: "This computer is signed out of Desde, so nothing syncs. Your changes are safe on this computer.",
  files: [],
  fix: "Run `/desde:connect` to sign in again."
};
function problemOfLast({ outcome, at }, server, now) {
  switch (outcome.state) {
    case "conflict":
    case "needs-choice":
      return syncProblemText({ state: outcome.state, files: outcome.files, detail: "" }, "computer");
    case "refused":
    case "crashed":
      return syncProblemText({ state: outcome.state, files: [], detail: outcome.detail }, "computer");
    case "busy":
      return syncProblemText({ state: "busy", files: [], detail: "" }, "computer");
    case "signed-out":
      return SIGNED_OUT;
    case "offline":
      return {
        heading: "Desde can't be reached",
        text: `The last sync, ${when(at, now)}, got no answer from ${server}. Your changes are safe on this computer.`,
        files: [],
        fix: "It tries again after each turn. Check that the server is running and that this computer is online."
      };
    default:
      return null;
  }
}
var written = ({ heading, text, files, fix }) => [`**${heading}.** ${text}`, ...files.map((file) => `- \`${file}\``), fix].join("\n");
async function describeStatus(cwd, now = /* @__PURE__ */ new Date()) {
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return "This folder isn't in a git repo, so there is nothing to sync.";
  const repo = top.stdout.trim();
  const link = await readRepoLink(repo);
  if (!link) return "This repo isn't connected to Desde. Run `/desde:connect` to start.";
  const dir = await stateFolder(repo);
  const [checkout, last, token] = [await readCheckoutState(repo), await readLast(dir), await readToken(link.server)];
  const connected = `Connected to ${last?.here?.project ?? "Desde"}${checkout.ready ? `, on ${checkout.branch}` : ""}.`;
  const address = last?.here?.address;
  const url = checkout.ready && address?.branch === checkout.branch ? `
${address.url}` : "";
  const withProblem = (problem2) => `${connected}
${written(problem2)}${url}`;
  if (token === null) return withProblem(SIGNED_OUT);
  if (await isSyncing(dir)) return `${connected} Syncing now.`;
  if (!checkout.ready) {
    return withProblem(syncProblemText({ state: "paused", files: [], detail: checkout.reason }, "computer"));
  }
  const whenDone = await countActiveTurns(dir) > 1 ? "when every Claude Code session in this folder has finished its turn" : "when this turn ends";
  const problem = last?.branch === checkout.branch || last?.outcome.state === "signed-out" ? problemOfLast(last, link.server, now) : null;
  if (problem) return withProblem(problem);
  if (last?.branch !== checkout.branch || last.outcome.state !== "synced") {
    return `${connected} This branch syncs by itself ${whenDone}.${url}`;
  }
  const version = (await readBranchLink(repo, checkout.branch))?.link.versionId;
  const changed = version ? await changedSince(repo, version) : null;
  const rest = !changed ? `${changed === 0 ? "Nothing is waiting to sync. " : ""}New work syncs by itself after each turn.` : `${changed === 1 ? "1 file" : `${changed} files`} changed since then. ${changed === 1 ? "It syncs" : "They sync"} ${whenDone}.`;
  return `${connected} Last synced ${when(last.at, now)}. ${rest}${url}`;
}

// src/sync/check.ts
var CHECKS_PER_TURN = 2;
var DONT_LOOK = "Finish your turn without looking in Desde. Say in one sentence that you didn't look, and why. Don't run another Desde command, don't change anything to solve this, and don't ask the person to choose.";
var notChecked = (why) => `Not checked. ${why}

${DONT_LOOK} The work stays safe on this computer, and the sync at the end of the turn handles it.`;
var nothingToOpen = (why) => `Not checked. The work is in Desde, but ${why}

${DONT_LOOK}`;
var HALF_DONE2 = "A check sends the whole folder, so it would show half-finished work.";
var OTHER_SESSION = `Another Claude Code session is working in this folder. ${HALF_DONE2}`;
var OWN_AGENT = `One of your agents may still be working in this folder. ${HALF_DONE2}`;
async function check(cwd, session, tries = 30, pause = 500) {
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0) return notChecked("This folder isn't in a git repo.");
  const repo = top.stdout.trim();
  const link = await readRepoLink(repo);
  if (!link) return notChecked("This repo isn't connected to Desde.");
  const dir = await stateDir(repo);
  const turn = await turnHere({ repo, dir }, session);
  const done = turn?.checks ?? 0;
  if (done >= CHECKS_PER_TURN) {
    return "Not sent. This turn has had its two checks. Finish your turn now, and say what you checked and what is still wrong. The work syncs by itself when the turn ends.";
  }
  if (await isOtherTurnActive(dir, session)) return notChecked(OTHER_SESSION);
  if (turn && await hasAgentIn(repo, turn.pid)) return notChecked(OWN_AGENT);
  let last = null;
  for (let i = 0; last === null && i < tries; i++) {
    if (i > 0) await new Promise((next) => setTimeout(next, pause));
    last = await runSync({ repo, kind: "claude", inTurn: true, session, sendOnly: true });
  }
  if (last === null) return notChecked("Another sync is still running.");
  if (last.outcome.state === "waiting") return notChecked(OTHER_SESSION);
  if (last.outcome.state === "newer") {
    return notChecked("Desde has newer work for this branch, from another computer. A check changes no files here.");
  }
  if (last.outcome.state !== "synced") {
    const { outcome } = last;
    const problem = outcome.state === "paused" ? syncProblemText({ state: "paused", files: [], detail: outcome.reason }, "computer") : problemOfLast(last, link.server, /* @__PURE__ */ new Date());
    return notChecked(problem ? written(problem) : "The work didn't go up.");
  }
  if (turn && session) await countCheck(dir, session);
  const address = last.here?.address;
  if (address?.branch !== last.branch || !address.prototype) return nothingToOpen("the server didn't say where it opens.");
  if (!address.prototype.canShow) {
    return nothingToOpen("this server can't show work that isn't pushed: every prototype on it shares one address.");
  }
  const leftOut = messageFor(last);
  return [
    `Sent to Desde.${turn ? ` This is check ${done + 1} of ${CHECKS_PER_TURN} in this turn.` : ""}`,
    `The page in Desde: ${address.url}`,
    ...address.prototype.address ? [`The prototype's own address: ${address.prototype.address}`] : [],
    ...leftOut ? [leftOut] : []
  ].join("\n");
}

// src/sync/hook.ts
import { spawn as spawn3 } from "node:child_process";

// src/sync/said.ts
var MAX_SAID = 200;
var LOOK_AT = 4e3;
function tidySentence(value) {
  if (typeof value !== "string") return null;
  const line = value.slice(0, LOOK_AT).replace(/\s+/g, " ").replace(/[\p{Cc}\p{Cs}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "").trim();
  if (line === "") return null;
  if (line.length <= MAX_SAID) return line;
  let cut = "";
  for (const letter of line) {
    if (cut.length + letter.length > MAX_SAID - 1) break;
    cut += letter;
  }
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX_SAID / 2 ? cut.slice(0, space) : cut).trimEnd()}\u2026`;
}
function withoutMarkdown(text) {
  return text.replace(/!?\[([^\][]*)\]\([^()\s]*\)/g, "$1").replace(/`+([^`]+)`+/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|[\s(])[*_]{1,2}([^\s*_](?:[^*_]*[^\s*_])?)[*_]{1,2}(?=$|[\s).,:;!?])/g, "$1$2");
}
function paragraphs(answer) {
  const found = [];
  let open = false;
  let isCode = false;
  for (const line of answer.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      isCode = !isCode;
      open = false;
      continue;
    }
    if (isCode) continue;
    if (/^\s*($|#{1,6}\s|\||([-*_]\s*){3,}$)/.test(line)) {
      open = false;
      continue;
    }
    const item = /^\s*(?:[-*+]|\d+[.)]|>)\s+(.*)$/.exec(line);
    if (item || !open) found.push(item?.[1] ?? line);
    else found[found.length - 1] += ` ${line}`;
    open = true;
  }
  return found;
}
function firstSentence(answer) {
  const segmenter = new Intl.Segmenter("en", { granularity: "sentence" });
  const sentences = [];
  for (const paragraph of paragraphs((answer ?? "").slice(0, LOOK_AT))) {
    const text = withoutMarkdown(paragraph).replace(/\s+/g, " ").trim();
    for (const { segment } of segmenter.segment(text)) {
      if (segment.trim() !== "") sentences.push(segment.trim());
    }
    if (sentences.length > 1) break;
  }
  const [first, second] = sentences;
  if (first === void 0) return null;
  const isLeadIn = first.split(" ").length <= 2 && /[.!]$/.test(first);
  return tidySentence(isLeadIn && second !== void 0 ? `${first} ${second}` : first);
}

// src/sync/hook.ts
var NOTHING = { person: null, claude: null };
var AGENTS = /* @__PURE__ */ new Set(["subagent", "workflow", "teammate"]);
var LEAVING = /* @__PURE__ */ new Set(["clear", "resume"]);
async function checkoutAround(cwd) {
  const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"]).catch(() => null);
  return top?.code === 0 ? top.stdout.trim() : null;
}
async function connectedFolder(cwd) {
  const repo = await checkoutAround(cwd);
  if (repo === null) return null;
  return await readRepoLink(repo) ? { repo, dir: await stateDir(repo) } : null;
}
async function saveWords(input, dir) {
  const { session_id: session, hook_event_name: event } = input;
  if (event === "Stop") return writeEnded(dir, { session, said: firstSentence(input.last_assistant_message), stopped: false });
  if (event === "SessionEnd" && !await isInTurn(dir, session) && await readEnded(dir)) return;
  await writeEnded(dir, { session, said: null, stopped: true });
}
async function endTurn(input, deps, folders) {
  const tasks = input.background_tasks ?? [];
  const working = tasks.filter((task) => AGENTS.has(task.type) && (task.status ?? "running") === "running");
  const agents = working.length;
  if (input.background_tasks && folders.length > 0) {
    await keepAgents(deps.claudePid, working.flatMap((task) => task.id ? [task.id] : []));
  }
  const waiting = [];
  for (const folder2 of folders) {
    const connected = (await connectedFolder(folder2.repo))?.repo === folder2.repo;
    if (connected) await saveWords(input, folder2.dir);
    if (connected && agents > 0) {
      await setTurn(folder2.dir, input.session_id, deps.claudePid, false, agents);
      waiting.push(folder2);
    } else {
      await clearTurn(folder2.dir, input.session_id);
    }
    if (!connected) continue;
    if (input.background_tasks) await clearUnsure(folder2.dir, deps.claudePid);
    else await markUnsure(folder2.dir, deps.claudePid);
    deps.startSync(folder2.repo, "claude");
  }
  if (waiting.length > 0) await saveTurnFolders(input.session_id, deps.claudePid, waiting, agents);
  else await forgetTurnFolders(input.session_id);
}
async function handleHook(input, deps) {
  const session = input.session_id;
  const here = await connectedFolder(input.cwd);
  switch (input.hook_event_name) {
    case "SessionStart": {
      if (input.source === "compact") return { person: null, claude: here ? CHECK_RULE : null };
      const editor = here ? await whoEdited(here.dir) : "hand";
      if (here) await clearTurn(here.dir, session);
      await takeOverAgents(session, deps.claudePid);
      if (here) {
        deps.startSync(here.repo, editor);
      } else {
        const repo = await checkoutAround(input.cwd);
        if (repo && await mayConnectByItself(repo)) deps.startSync(repo, "hand");
      }
      return { person: null, claude: here ? CHECK_RULE : null };
    }
    case "UserPromptSubmit": {
      const folders = withFolder(await readTurnFolders(session), here);
      if (folders.length > 0) await saveTurnFolders(session, deps.claudePid, folders);
      const repo = here?.repo ?? await checkoutAround(input.cwd);
      const notice = repo ? await takeNotice(repo) : null;
      const message = here ? await startTurn(here, session, deps.claudePid) : null;
      return {
        person: [notice, message].filter((line) => line !== null).join("\n") || null,
        // The repo connected by itself after this conversation began, so Claude doesn't know the rule yet.
        claude: here && notice !== null ? CHECK_RULE : null
      };
    }
    case "SubagentStart":
      if (here && input.agent_id) await markAgent(deps.claudePid, input.agent_id, here.repo);
      return NOTHING;
    case "SubagentStop":
      if (input.agent_id) await clearAgent(deps.claudePid, input.agent_id);
      return NOTHING;
    case "Stop":
    case "StopFailure":
    case "Interrupt":
      await endTurn(input, deps, withFolder(await readTurnFolders(session), here));
      return NOTHING;
    case "SessionEnd": {
      if (LEAVING.has(input.reason ?? "") && await hasAgents(session)) return NOTHING;
      const folders = await readTurnFolders(session);
      if (folders.length > 0) await endTurn(input, deps, withFolder(folders, here));
      return NOTHING;
    }
    default:
      return NOTHING;
  }
}
async function startTurn({ repo, dir }, session, claudePid) {
  const editor = await whoEdited(dir);
  const others = await anyTurnActive(dir);
  const checkout = await readCheckoutState(repo);
  const link = checkout.ready ? await readBranchLink(repo, checkout.branch) : null;
  await setTurn(dir, session, claudePid, true);
  const last = await readLast(dir);
  if (link && !link.renamed && !others && last?.outcome.state !== "refused") {
    const ended = await readEnded(dir);
    await takeSnapshot(repo, link.link.versionId, ended ? "claude" : editor, ended).then(() => clearEnded(dir, ended)).catch(() => void 0);
  }
  if (!last) return null;
  let next = last;
  let message = messageFor(last);
  if (last.outcome.state === "synced") {
    if (message === (last.shown ?? null)) message = null;
    else next = { ...next, shown: message ?? void 0 };
  }
  let warning = null;
  const { here } = last;
  if (here && checkout.ready && here.version === link?.link.versionId && here.others.some((other) => !here.shown.includes(other.version))) {
    warning = alsoWorkingMessage(here.others, checkout.branch);
    next = { ...next, here: { ...here, shown: here.others.map((other) => other.version) } };
  }
  if (next !== last) await writeLast(dir, next);
  return [message, warning, await newAddressLine(repo, last)].filter((line) => line !== null).join("\n") || null;
}
async function newAddressLine(repo, last) {
  const address = last.outcome.state === "synced" ? last.here?.address : void 0;
  return address && await isNewAddress(repo, address.branch, address.url) ? addressMessage(address) : null;
}
function startDetachedSync(script) {
  return (repo, kind) => {
    spawn3(process.execPath, [script, "worker", kind], { cwd: repo, detached: true, stdio: "ignore" }).on("error", () => void 0).unref();
  };
}

// src/sync/cli.ts
var CONFLICT_FLAGS = [
  ["--keep-laptop", "laptop"],
  ["--keep-desde", "desde"]
];
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  const cwd = process.cwd();
  switch (command) {
    case "hook": {
      const input = JSON.parse(await readStdin());
      const { person, claude } = await handleHook(input, {
        claudePid: process.ppid,
        startSync: startDetachedSync(fileURLToPath(import.meta.url))
      }).catch((error) => ({ person: crashMessage(error instanceof Error ? error.message : String(error)), claude: null }));
      const answer = {
        ...person ? { systemMessage: person } : {},
        ...claude ? { hookSpecificOutput: { hookEventName: input.hook_event_name, additionalContext: claude } } : {}
      };
      if (person || claude) process.stdout.write(JSON.stringify(answer));
      return;
    }
    case "worker":
      await connectByItself(cwd);
      await runSync({ repo: cwd, kind: args[0] === "hand" || args[0] === "hand-or-claude" ? args[0] : "claude" });
      return;
    case "connect": {
      const top = await tryGit(cwd, ["rev-parse", "--show-toplevel"]);
      const repo = top.code === 0 ? top.stdout.trim() : null;
      const choice = args.indexOf("--project");
      const projectId = choice === -1 ? void 0 : args[choice + 1];
      const server = args[0]?.startsWith("--") ? void 0 : args[0];
      const result = await connect({ repo, server, projectId });
      switch (result.state) {
        case "signed-in":
          console.log("Signed in. A repo that belongs to a project in Desde connects when you start Claude Code in it.");
          return;
        case "no-project":
          console.log(
            result.address ? `Signed in. No project in Desde uses this repo (${result.address}). Add it there, then run /desde:connect again.` : "Signed in. This repo has no remote named origin. Desde uses its address to find the project."
          );
          return;
        case "choose-project":
          console.log(JSON.stringify(result, null, 2));
          console.log("Several projects in Desde use this repo.");
          return;
        case "connected": {
          console.log(`Connected to ${result.name}.`);
          const last = await runSync({ repo: cwd, kind: "hand", inTurn: true });
          console.log(last ? messageFor(last) ?? "Synced. From now on, your work syncs by itself after each turn, on new branches too." : "Another sync is running.");
          const address = last ? await newAddressLine(cwd, last) : null;
          if (address) console.log(address);
          console.log(`
For Claude, not for the user:
${CHECK_RULE}`);
          return;
        }
      }
      return;
    }
    case "disconnect":
      await disconnect(await git(cwd, ["rev-parse", "--show-toplevel"]));
      console.log("This copy of the repo no longer syncs with Desde. Work that is already there stays. Run /desde:connect to start again.");
      return;
    case "status":
      console.log(await describeStatus(cwd));
      return;
    case "check":
      console.log(await check(cwd, process.env.CLAUDE_CODE_SESSION_ID));
      return;
    case "sync": {
      const keep = CONFLICT_FLAGS.filter(([flag]) => args.includes(flag)).map(([, side]) => side);
      if (keep.length > 1) throw new Error("Choose one: --keep-laptop or --keep-desde.");
      const last = await runSync({
        repo: cwd,
        kind: "claude",
        inTurn: true,
        session: process.env.CLAUDE_CODE_SESSION_ID,
        keep: keep[0],
        choice: args.includes("--bring-in") ? "bring-in" : args.includes("--start-from-laptop") ? "keep-laptop" : void 0
      });
      console.log(JSON.stringify(last?.outcome ?? { state: "running" }, null, 2));
      console.log(last ? messageFor(last) ?? "Synced." : "Another sync is running.");
      return;
    }
    default:
      throw new Error(`Unknown command: ${command ?? ""}`);
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = process.argv[2] === "hook" ? 0 : 1;
});
