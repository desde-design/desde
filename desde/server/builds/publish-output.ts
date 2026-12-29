/**
 * The shared "a directory of built files becomes the live deployment" path.
 *
 * Extracted from `builds/routes.ts`, whose own docstring said the
 * bundle-upload route was the escape hatch and that "Phase 3's build runner
 * will reuse this same extract-and-activate path." Two copies of this would
 * drift.
 *
 * The root-absolute-asset-reference scan is the same idea, one module over:
 * it used to live ONLY in the upload lane (an ad hoc regex keyed off the
 * bundle's own top-level directory names), so the build lane quietly had no
 * scan at all — the risk this file's own extraction was meant to prevent,
 * for one specific check. `build/root-absolute-scan.ts` closes that: both
 * lanes now call `scanOutputTreeForRootAbsoluteAssets` against the final
 * output tree, after this module's `publishOutputDir` has written it.
 *
 * The upload lane owns un-tarring (that is upload-specific); this owns
 * everything from "there is a directory on disk" onward, which is exactly
 * what the two lanes share.
 *
 * SECURITY — this module is the last thing standing between attacker-authored
 * repo content and the asset store, so the symlink rules below are load
 * bearing. See `collectOutputFiles`.
 */
import { promises as fs } from "node:fs"
import { join, relative, resolve, sep } from "node:path"
import type { AssetStore } from "../shared/assets/types"
import type { Deployment } from "../shared/storage/types"
import { supersededDeployments, type RetentionStorage } from "./retention"

/** Thrown when the output directory escapes, or an entry inside it does. */
export class UnsafeOutputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnsafeOutputError"
  }
}

/** The way out of a wrong output folder. The same words are on the settings form. */
export const CHANGE_OUTPUT_FOLDER =
  "Change it in Repository settings, or clear it to find the folder automatically."

/**
 * Resolves `outputDir` against the checkout root and proves the result is
 * still inside it, following symlinks.
 *
 * Phase 3c-1 validates the REQUEST-supplied half of `outputDir` (charset
 * allowlisted, no `..` segment, no absolute path, no bare `.`). It cannot
 * validate repo CONTENT, and repo content is attacker-controlled: a repo that
 * commits `dist` as a symlink to `/` reaches outside the checkout with a
 * completely legitimate `outputDir: "dist"`. Only a post-resolution
 * `realpath` catches that, which is why this runs at build time rather than
 * being pushed back onto the connect-time validator.
 *
 * `realpath` is applied to BOTH sides: the checkout root itself may sit under
 * a symlinked temp dir (on macOS `/var` → `/private/var`, which would make a
 * naive string comparison fail on every build).
 */
export async function resolveOutputDir(checkoutRoot: string, outputDir: string): Promise<string> {
  const realRoot = await fs.realpath(checkoutRoot)
  const candidate = resolve(realRoot, outputDir)
  let realOut: string
  try {
    realOut = await fs.realpath(candidate)
  } catch {
    throw new UnsafeOutputError(`Output folder "${outputDir}" does not exist after the build. ${CHANGE_OUTPUT_FOLDER}`)
  }
  if (realOut !== realRoot && !realOut.startsWith(realRoot + sep)) {
    // Deliberately does NOT name the resolved path — that would report host
    // filesystem layout back to whoever authored the repo.
    throw new UnsafeOutputError(`Output folder "${outputDir}" resolves outside the repository`)
  }
  const stat = await fs.stat(realOut)
  if (!stat.isDirectory()) {
    throw new UnsafeOutputError(`Output folder "${outputDir}" is a file, not a folder. ${CHANGE_OUTPUT_FOLDER}`)
  }
  return realOut
}

/**
 * Walks the output tree WITHOUT following symlinks and returns repo-relative
 * POSIX paths.
 *
 * Symlinks are **refused, not skipped**. Skipping is the tempting choice — it
 * keeps a build "working" — but a build whose output silently omits files
 * produces a prototype that is broken in a way nobody can explain from the
 * build log. Refusing is louder and truthful: something in the output tree
 * points somewhere it should not, and the operator gets told which entry.
 *
 * `lstat` (not `stat`) is the whole point: `stat` follows the link and would
 * happily report a symlink-to-`/etc/passwd` as an ordinary file.
 */
export async function collectOutputFiles(outputRoot: string): Promise<string[]> {
  const out: string[] = []
  async function walk(dir: string): Promise<void> {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      const rel = relative(outputRoot, full).split(sep).join("/")
      if (entry.isSymbolicLink()) {
        throw new UnsafeOutputError(`Build output contains a symlink ("${rel}"), which is not published`)
      }
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out.push(rel)
      // Anything else (fifo, socket, device) is silently not a publishable
      // asset; there is nothing to serve and nothing to warn about.
    }
  }
  await walk(outputRoot)
  return out.sort()
}

export interface PublishResult {
  fileCount: number
  totalBytes: number
}

/**
 * Writes an already-validated output directory into the `AssetStore` under a
 * deployment id.
 *
 * `maxTotalBytes` is a real bound, not a formality: without it a repo whose
 * build emits a multi-gigabyte artifact fills the viewer's disk. Exceeding it
 * throws rather than truncating — a half-published deployment that serves an
 * `index.html` with missing chunks looks like a working deploy and is worse
 * than a failed one.
 */
export async function publishOutputDir(
  assets: AssetStore,
  deploymentId: string,
  outputRoot: string,
  files: string[],
  maxTotalBytes: number,
): Promise<PublishResult> {
  let totalBytes = 0
  for (const relPath of files) {
    const full = join(outputRoot, relPath)
    // `stat` BEFORE `readFile` (K01): `readFile` buffers the whole file into
    // memory before this loop gets a chance to reject it, so a single
    // artifact bigger than `maxTotalBytes` (a stray video, an unminified
    // source map) would still spike RSS by that file's full size before the
    // cap could ever fire. Sizing from `stat` means an oversized file is
    // refused without ever being read.
    const stat = await fs.stat(full)
    totalBytes += stat.size
    if (totalBytes > maxTotalBytes) {
      throw new UnsafeOutputError(
        `Build output exceeds the ${Math.floor(maxTotalBytes / (1024 * 1024))}MB limit`,
      )
    }
    const body = await fs.readFile(full)
    await assets.put(deploymentId, relPath, body)
  }
  return { fileCount: files.length, totalBytes }
}

/**
 * How many builds of the main branch keep their files, counting the one the
 * project opens. Before this nothing reclaimed them, and every build left a
 * full copy on disk for good (S5).
 */
export const DEPLOYMENT_RETENTION_COUNT = 5

/**
 * Deletes the files of builds nobody can open any more. See
 * `supersededDeployments` for which those are. Runs after a deployment goes
 * live and after a branch is deleted.
 *
 * Best effort: both callers run it when the real change is already stored, so
 * a failure here is logged and must not turn that change into an error (codex
 * round 11). One failure does not stop the rest, and the next run tries it
 * again. The deployment's row stays, with its log.
 */
export async function pruneSupersededDeploymentAssets(
  storage: RetentionStorage,
  assets: Pick<AssetStore, "deleteDeployment">,
  projectId: string,
  /**
   * Awaited before each deletion. `server/index.ts` closes the deployment's
   * loopback listener here, which would otherwise hold one of a container's
   * fixed ports until the idle reap (codex round 32).
   */
  beforeRemove?: (deploymentId: string) => Promise<void>,
): Promise<void> {
  let stale: Deployment[]
  try {
    stale = await supersededDeployments(storage, projectId, DEPLOYMENT_RETENTION_COUNT)
  } catch (error) {
    console.error(`[viewer] failed to prune superseded deployments for project ${projectId}:`, error)
    return
  }
  for (const d of stale) {
    try {
      await beforeRemove?.(d.id)
      await assets.deleteDeployment(d.id)
    } catch (error) {
      console.error(`[viewer] failed to prune superseded deployment ${d.id}:`, error)
    }
  }
}
