import { spawn } from "node:child_process"

export interface GitResult {
  code: number
  stdout: string
  stderr: string
}

export interface GitOptions {
  /** Added to the environment. Secrets go here, never in `args`: other programs can read arguments. */
  env?: Record<string, string>
  input?: string
}

/** Runs git and reports how it ended. Never throws for a non-zero exit. */
export function tryGit(cwd: string, args: string[], opts: GitOptions = {}): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    // The repo's own git hooks never run: a `pre-push` hook could run a whole test suite.
    const child = spawn("git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      // OPTIONAL_LOCKS=0 stops `git status` from rewriting the user's index.
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...opts.env },
      stdio: ["pipe", "pipe", "pipe"],
    })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk))
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk))
    child.on("error", reject)
    child.on("close", (code) =>
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      }),
    )
    child.stdin.on("error", () => undefined)
    child.stdin.end(opts.input ?? "")
  })
}

export class GitError extends Error {
  readonly name = "GitError"
  constructor(readonly args: string[], readonly result: GitResult) {
    super(`git ${args[0] ?? ""} failed (${result.code}): ${result.stderr.trim()}`)
  }
}

/** Runs git and returns its output without the final newline. Throws `GitError` on failure. */
export async function git(cwd: string, args: string[], opts: GitOptions = {}): Promise<string> {
  const result = await tryGit(cwd, args, opts)
  if (result.code !== 0) throw new GitError(args, result)
  return result.stdout.replace(/\n$/, "")
}

/** The commit a ref points at, or null when the ref does not exist. */
export async function readRef(cwd: string, ref: string, opts?: GitOptions): Promise<string | null> {
  const result = await tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], opts)
  return result.code === 0 ? result.stdout.trim() : null
}

export async function treeOf(cwd: string, commit: string): Promise<string> {
  return git(cwd, ["rev-parse", `${commit}^{tree}`])
}

export function splitNul(text: string): string[] {
  return text.split("\0").filter((part) => part !== "")
}
