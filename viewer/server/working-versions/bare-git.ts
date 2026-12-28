import * as anyGit from "../../../src/sync/git"

/**
 * Git for the server's own repos, which are bare. With `safe.bareRepository`
 * set to `explicit`, git doesn't open a bare repo that it finds by itself, so
 * `GIT_DIR` names it.
 */
const named = (dir: string, opts: anyGit.GitOptions = {}): anyGit.GitOptions => ({ ...opts, env: { ...opts.env, GIT_DIR: dir } })

export const git = (dir: string, args: string[], opts?: anyGit.GitOptions): Promise<string> => anyGit.git(dir, args, named(dir, opts))

export const tryGit = (dir: string, args: string[], opts?: anyGit.GitOptions): Promise<anyGit.GitResult> =>
  anyGit.tryGit(dir, args, named(dir, opts))

/** The commit a ref points at, or null when the ref does not exist. */
export const readRef = (dir: string, ref: string): Promise<string | null> => anyGit.readRef(dir, ref, named(dir))

export const createRepo = (dir: string): Promise<string> => git(dir, ["init", "-q", "--bare"])
