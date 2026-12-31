/**
 * The in-process `BuildRunner`: clone → install → build → publish.
 *
 * Runs the repository's own commands on this host as this process. See
 * `exec.ts` for the trust model — this is not a sandbox, and the job here is
 * to avoid widening the blast radius rather than to contain it.
 */
import { mkdtemp, rm, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AssetStore } from "../shared/assets/types"
import type { BuildStep, BuildWarning, ProjectRepoConfig } from "../shared/storage/types"
import { INTERRUPTED_BUILD_LOG_LINE } from "../shared/storage/log-append"
import { findCurrentRepo } from "../shared/github/current-repo"
import type { GitHubAppClient } from "../shared/github/types"
import { checkoutDirFor, keepCheckout } from "./checkouts"
import { buildEnv, buildStepEnv, execStep, redact } from "./exec"
import { inspectBuild } from "./frameworks"
import type { FrameworkAdapter } from "./frameworks"
import { listSiteFolders } from "./frameworks/site-folder"
import {
  CHANGE_OUTPUT_FOLDER,
  UnsafeOutputError,
  collectOutputFiles,
  publishOutputDir,
  resolveOutputDir,
} from "./publish-output"
import { scanOutputTreeForRootAbsoluteAssets } from "./root-absolute-scan"
import type { BuildRequest, BuildResult, BuildRunner } from "./types"

export interface InProcessBuildRunnerOptions {
  assets: AssetStore
  githubApp: GitHubAppClient
  /** Where a `server`-shaped build's checkout is kept. `<dataDir>/checkouts`. */
  checkoutsRoot: string
  /** Overrides the framework adapters `inspectBuild` tries, in order. Tests only. */
  adapters?: FrameworkAdapter[]
  apiBaseUrl?: string
  timeoutMs?: number
  maxOutputBytes?: number
  maxTotalOutputBytes?: number
  /**
   * Overrides how a clone URL is derived from the repo config. Real reason
   * to exist: a self-hosted GitHub whose git host isn't simply its API host
   * minus the `api.` prefix. It also lets tests clone from a local path,
   * which keeps the real clone/checkout/publish code path under test with no
   * network and no GitHub App — the alternative was mocking the one step
   * whose behaviour actually matters.
   */
  cloneUrlFor?: (repo: ProjectRepoConfig) => string
}

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000
const DEFAULT_MAX_LOG_BYTES = 512 * 1024
const DEFAULT_MAX_OUTPUT_BYTES = 200 * 1024 * 1024

export function createInProcessBuildRunner(opts: InProcessBuildRunnerOptions): BuildRunner {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_LOG_BYTES
  const maxTotalOutputBytes = opts.maxTotalOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES

  return {
    async run(request: BuildRequest): Promise<BuildResult> {
      const { repo: saved, build, onLog, signal } = request
      const branch = build.branch ?? saved.branch
      // Populated once the installation token is minted, below. `say`
      // redacts against whatever this array holds AT CALL TIME — every
      // `say()` call in this function happens after minting, so this is a
      // forward reference, not a race. If `say` bypassed `redact()`,
      // runner-authored text (which is where the operator's
      // free-text install/build command line shows up) would go out unscrubbed
      // while bytes captured from the child's stdout/stderr, via the exact
      // same `redact()`, would not.
      const secrets: string[] = []
      const say = (text: string) => onLog({ stream: "runner", text: redact(text, secrets) })

      /*
        Phase tracking, for the build detail's step list.

        `beginStep` closes the previous phase as succeeded and opens the next
        — a build only reaches phase N+1 by completing phase N, so there is no
        way to open one without the one before it having worked. `failStep`
        closes the open phase as failed and is called from `fail()`, which is
        the single exit every failure path already goes through.

        Names are the FIXED four, never the commands that implement them. A
        step called after `repo.installCommand` would put the operator's
        install line in front of every project reader, which is the exact
        thing `buildLog` is withheld from non-owners to prevent.
      */
      const steps: BuildStep[] = []
      const publishSteps = () => request.onSteps?.(steps.map((step) => ({ ...step })))
      const closeOpenStep = (status: "succeeded" | "failed") => {
        const open = steps[steps.length - 1]
        if (open && open.status === "running") {
          open.status = status
          open.endedAt = new Date().toISOString()
        }
      }
      const beginStep = (name: BuildStep["name"]) => {
        closeOpenStep("succeeded")
        steps.push({ name, status: "running", startedAt: new Date().toISOString() })
        publishSteps()
      }
      const failStep = () => {
        closeOpenStep("failed")
        publishSteps()
      }

      // One temp root per build, removed in `finally` on every exit path —
      // success, failure, timeout, throw. It doubles as the child's HOME and
      // TMPDIR so npm/git scratch files never touch the real ones.
      const workRoot = await mkdtemp(join(tmpdir(), "viewer-build-"))
      const checkout = join(workRoot, "repo")
      const home = join(workRoot, "home")

      let token: string | null = null
      let commitSha: string | null = request.commitSha ?? null
      let commitMessage: string | null = null

      try {
        await mkdir(home, { recursive: true })
        await mkdir(checkout, { recursive: true })

        const minted = await opts.githubApp.createInstallationToken(saved.installationId)
        token = minted.token
        // Every step (runner-authored AND child-captured, now `say` too)
        // scrubs the token. The `-c http.extraHeader` form below keeps it
        // out of the URL, but assume one path leaks it anyway — git is
        // verbose and the build log is shown in the UI.
        secrets.push(token)
        const found = await findCurrentRepo(opts.githubApp, saved)
        const repo = found ? { ...saved, owner: found.owner, name: found.name } : saved

        const env = buildEnv(home, {
          // Nothing may prompt: a build that blocks on a credential prompt
          // would sit there until the timeout with no useful log.
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "/bin/echo",
        })
        // `NODE_ENV=production` belongs on the BUILD step only — on install it
        // makes *npm* omit devDependencies (pnpm and Yarn Berry do not —
        // measured), which is where the build
        // toolchain lives. See `buildStepEnv`.
        const buildOnlyEnv = buildStepEnv(home, {
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "/bin/echo",
        })
        const step = (
          command: string,
          args: string[],
          shell = false,
          stepEnv: Record<string, string> = env
        ) =>
          execStep(command, args, {
            cwd: shell ? checkout : workRoot,
            shell,
            timeoutMs,
            maxOutputBytes,
            env: stepEnv,
            secrets,
            signal,
            onLog: (stream, text) => onLog({ stream, text }),
          })

        // The token goes in a HEADER, never in the URL. The obvious
        // `https://x-access-token:TOKEN@github.com/...` form writes the
        // credential into .git/config, into `ps` output, and into git's own
        // error messages — all three outlive the build.
        const host = new URL(opts.apiBaseUrl ?? "https://api.github.com").host.replace(/^api\./, "")
        const cloneUrl = opts.cloneUrlFor
          ? opts.cloneUrlFor(repo)
          : `https://${host}/${repo.owner}/${repo.name}.git`
        const authHeader = `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`

        beginStep("Clone")
        say(`Cloning ${repo.owner}/${repo.name} @ ${branch}\n`)
        // Shallow: a full-history clone of a large repo costs minutes for
        // nothing — a build only ever needs one tree.
        const cloneArgs = ["-c", `http.extraHeader=${authHeader}`, "clone", "--depth", "1"]
        if (!request.commitSha) cloneArgs.push("--branch", branch, "--single-branch")
        cloneArgs.push(cloneUrl, checkout)
        const cloned = await step("git", cloneArgs)
        if (cloned.code !== 0) {
          return await fail(cloned.timedOut ? "Clone timed out" : "Clone failed")
        }

        if (request.commitSha) {
          // A specific commit may not be in a depth-1 clone of the branch
          // tip, so fetch it explicitly before checking out.
          const fetched = await step("git", [
            "-c",
            `http.extraHeader=${authHeader}`,
            "-C",
            checkout,
            "fetch",
            "--depth",
            "1",
            "origin",
            request.commitSha,
          ])
          if (fetched.code !== 0) return await fail(`Commit ${request.commitSha} not found`)
          const checkedOut = await step("git", ["-C", checkout, "checkout", "--detach", "FETCH_HEAD"])
          if (checkedOut.code !== 0) return await fail(`Could not check out ${request.commitSha}`)
        }

        const rev = await step("git", ["-C", checkout, "rev-parse", "HEAD"])
        if (rev.code === 0) commitSha = rev.output.trim().split("\n").pop() ?? commitSha
        // The subject line only (`%s`), capped: it renders on a one-line
        // build card, and a runaway first line in someone's commit
        // must not become a runaway row. Best-effort like the sha above — a
        // failure here is not a failed build.
        const subject = await step("git", ["-C", checkout, "log", "-1", "--format=%s"])
        if (subject.code === 0) {
          const line = subject.output.trim().split("\n").pop()?.trim() ?? ""
          if (line.length > 0) commitMessage = line.slice(0, 200)
        }

        // `shell: true` from here: the repo's own commands are arbitrary
        // shell by contract. Everything ABOVE used an argv array precisely so
        // nothing derived from `branch` could reach a shell.
        //
        // The command line itself is NOT echoed. `installCommand` /
        // `buildCommand` are operator-authored free text (repo/routes.ts
        // validates only length, not shape) — the connect-time UI already
        // shows the operator their own command, so nothing is lost by not
        // repeating it in every build's log, and it is exactly where a
        // private-registry credential inlined into the command
        // (`NPM_TOKEN=... npm ci`) would otherwise land in a log readable by
        // every project owner/admin.

        // Only when the project names no output folder: what is here already
        // is how the build's own pages are told from the repository's, and an
        // install step can make them too. With nothing to build, whatever is
        // here is the site.
        const before =
          repo.outputDir === "" && repo.buildCommand.trim() ? await listSiteFolders(checkout) : undefined

        // An empty command means there is nothing to do. The step is left out
        // of the list rather than shown as done, because it never ran.
        if (repo.installCommand.trim()) {
          say(`\nInstalling dependencies\n`)
          beginStep("Install")
          const installed = await step(repo.installCommand, [], true)
          if (installed.code !== 0) {
            return await fail(installed.timedOut ? "Install timed out" : "Install failed")
          }
        } else {
          say(`\nNo install command, so nothing to install\n`)
        }

        if (repo.buildCommand.trim()) {
          say(`\nBuilding\n`)
          beginStep("Build")
          const built = await step(repo.buildCommand, [], true, buildOnlyEnv)
          if (built.code !== 0) {
            return await fail(built.timedOut ? "Build timed out" : "Build failed")
          }
        } else {
          say(`\nNo build command, so nothing to build\n`)
        }

        beginStep("Publish")
        const shape = await inspectBuild(checkout, repo.outputDir, opts.adapters, before)
        switch (shape.kind) {
          case "server": {
            say(`\nPublishing as a server prototype (${shape.reason}). The output folder is not used.\n`)
            // Awaited BEFORE `keepCheckout` moves the checkout into place, so
            // whatever `prepare` writes (Next's standalone output copying
            // `static/`/`public/` alongside the standalone server, say — see
            // `frameworks/next.ts`) travels with the move instead of being
            // written to a temp directory that is about to be discarded.
            await shape.prepare?.(checkout)
            const dest = checkoutDirFor(opts.checkoutsRoot, build.id)
            // The scratch HOME is not kept; only the repo.
            await keepCheckout(checkout, dest)
            say(`Kept the checkout for ${shape.start.join(" ")}\n`)
            closeOpenStep("succeeded")
            publishSteps()
            return {
              ok: true,
              commitSha,
              commitMessage,
              fileCount: 0,
              warnings: null,
              serve: "server",
              serverStart: shape.start,
              serverCwd: shape.cwd ?? null,
            }
          }
          case "unsupported":
            // An adapter that detected a server build
            // it cannot actually RUN (its launcher binary is not installed)
            // reports this instead of a `server` shape it already knows is
            // broken. Treated as an ordinary build failure: `fail` writes
            // the reason as the last line of the build log and ends the
            // build `failed`, rather than spending the restart budget
            // on a cold start that would ENOENT every time.
            return await fail(shape.reason)
          case "static":
            break
          default: {
            // Unreachable for any `BuildShape` — which is the point. The
            // annotation is the compile-time guard (a new kind stops
            // assigning to `never`).
            const _exhaustive: never = shape
            return _exhaustive
          }
        }
        if (repo.outputDir === "") {
          say(`\nPublishing ${shape.outputDir} (${shape.reason})\n`)
        } else if (shape.outputDir !== repo.outputDir) {
          say(`\nPublishing ${shape.outputDir} (${shape.reason}; the configured "${repo.outputDir}" is not used)\n`)
        } else {
          say(`\nPublishing ${shape.outputDir}\n`)
        }
        const outputRoot = await resolveOutputDir(checkout, shape.outputDir)
        const files = await collectOutputFiles(outputRoot)
        if (!files.includes("index.html")) {
          throw new UnsafeOutputError(
            `Output folder "${shape.outputDir}" has no index.html directly inside it. ${CHANGE_OUTPUT_FOLDER}`,
          )
        }
        const published = await publishOutputDir(
          opts.assets,
          build.id,
          outputRoot,
          files,
          maxTotalOutputBytes,
        )
        say(`Published ${published.fileCount} files (${Math.ceil(published.totalBytes / 1024)} KB)\n`)

        // Same shared scan the upload lane runs — see
        // `root-absolute-scan.ts`'s header comment. Never allowed to fail
        // the build: a scan bug must not turn a successful publish into a
        // reported build failure.
        let warnings: BuildWarning[] | null = null
        try {
          const scan = await scanOutputTreeForRootAbsoluteAssets(outputRoot, files)
          if (scan.findings.length > 0 && scan.summary !== null) {
            warnings = [{ kind: "root-absolute-assets", summary: scan.summary, findings: scan.findings }]
            say(`Warning: ${scan.summary}\n`)
          }
        } catch (scanError) {
          console.error(`[viewer] root-absolute asset scan failed for build ${build.id}:`, scanError)
        }

        // The last phase closes here rather than in `beginStep`, because
        // there is no phase after Publish to open and close it as a side
        // effect.
        closeOpenStep("succeeded")
        publishSteps()
        return {
          ok: true,
          commitSha,
          commitMessage,
          fileCount: published.fileCount,
          warnings,
          serve: "static",
          serverStart: null,
          serverCwd: null,
        }
      } catch (error) {
        // `UnsafeOutputError` is authored for a human and safe to show. Any
        // other throw may carry host detail, so it is logged server-side and
        // reported generically — the same discipline the OAuth provider uses.
        if (error instanceof UnsafeOutputError) return await fail(error.message)
        console.error(`[viewer] build ${build.id} threw:`, error)
        return await fail("Build failed unexpectedly. See the server log.")
      } finally {
        await rm(workRoot, { recursive: true, force: true }).catch(() => {})
      }

      async function fail(reason: string): Promise<BuildResult> {
        // Every failure path already funnels through here, so closing the
        // open phase in one place beats remembering it at each `return
        // await fail(...)` — there are six of them.
        failStep()
        // A step killed by a shutdown comes back as "timed out". Say what
        // happened, in the words a harder stop leaves in the same place.
        say(signal?.aborted ? INTERRUPTED_BUILD_LOG_LINE : `\n${reason}\n`)
        // A failure BEFORE `publishOutputDir` never wrote anything
        // under this build id, so this is a harmless no-op in the
        // common case (clone/install/build failed). A failure INSIDE or
        // just after publish (over the byte cap, a mid-loop I/O error) can
        // have already written some files to the asset store before
        // throwing — without this, every such failure permanently strands a
        // directory of orphaned files whose build never activates,
        // exactly the upload lane's `fail()` already guards against.
        try {
          await opts.assets.deleteBuild(build.id)
        } catch (cleanupError) {
          console.error(`[viewer] failed to clean up assets for failed build ${build.id}:`, cleanupError)
        }
        // Mirrors the assets cleanup above: a failure after `keepCheckout` has
        // already moved a checkout into place (a scan/publish step failing
        // for a `server`-shaped build, once one exists) must not strand it.
        await rm(checkoutDirFor(opts.checkoutsRoot, build.id), { recursive: true, force: true }).catch(() => {})
        return {
          ok: false,
          commitSha,
          commitMessage,
          fileCount: 0,
          // Scrubbed like the log: this one is stored on the build and emailed.
          failureReason: redact(reason, secrets),
          serve: "static",
          serverStart: null,
          serverCwd: null,
        }
      }
    },
  }
}
