import { lstat, readdir, readFile, stat } from "node:fs/promises"
import { basename, dirname, join } from "node:path"

async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory()
  } catch {
    return false
  }
}

/**
 * A directory that is not a symbolic link. The scans below walk with this,
 * never {@link isDir}, so a link a repository committed (`dist ->
 * /somewhere`) cannot lead them out of the checkout: they would otherwise
 * read another checkout's, or the host's, build output as this one's
 * (codex round 31, found by the build runner's own escape test).
 */
async function isRealDir(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isDirectory()
  } catch {
    return false
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile()
  } catch {
    return false
  }
}

/** True when `<dir>/package.json` lists `name` under dependencies or devDependencies. */
async function dependsOnAt(dir: string, name: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>
      devDependencies?: Record<string, unknown>
    }
    return Boolean(pkg.dependencies?.[name] ?? pkg.devDependencies?.[name])
  } catch {
    return false
  }
}

/**
 * True when the checkout root's own `package.json` lists `name`. A thin
 * alias over {@link dependsOnAt} for the common case of asking about the
 * checkout root itself, kept so every existing call site did not need to
 * change name.
 */
async function dependsOn(checkoutRoot: string, name: string): Promise<boolean> {
  return dependsOnAt(checkoutRoot, name)
}

/**
 * The package that owns a found build output (codex round 29, item 1;
 * widened in round 31): the nearest ancestor of `rel` (a path relative to
 * the checkout root, such as a dist dir, a build dir, or a Nitro output
 * dir) that holds a `package.json`, relative to the root, or `null` when no
 * ancestor below the root does and the root's own package is the owner.
 *
 * In an npm or pnpm workspace this is the app package's own directory
 * (`apps/web`), the one whose `package.json`, not the workspace root's,
 * declares the framework. It stays `apps/web` for a custom nested output
 * dir too (`apps/web/build/next`): round 29 took the output's parent, which
 * named `apps/web/build`, a directory that owns nothing.
 */
async function owningPackageDir(
  checkoutRoot: string,
  rel: string,
  options: {
    /**
     * Also consider `rel` itself (codex round 41). A build OUTPUT is never
     * its own package, so the scans start at its parent; the prototype's
     * configured output dir can be the app directory itself (`apps/web`),
     * and starting at its parent read that as the root's.
     */
    self?: boolean
  } = {},
): Promise<string | null> {
  // The directory itself counts only when its `package.json` is one someone
  // wrote: a Next dist dir carries a generated `{"type":"commonjs"}` (codex
  // round 42), and reading `.next` as the app sent the scan under it.
  if (options.self && (await isAuthoredPackage(join(checkoutRoot, rel)))) return rel === "." ? null : rel
  for (let dir = dirname(rel); dir !== "." && dir !== "/" && dir !== ""; dir = dirname(dir)) {
    if (await isFile(join(checkoutRoot, dir, "package.json"))) return dir
  }
  return null
}

/**
 * `<dir>/package.json` exists and says more than `type`: a package someone
 * wrote, not a build's generated manifest. `name` alone would not do (codex
 * round 45): a private workspace package may omit it, while a generated
 * `{"type":"commonjs"}` is the whole of what a build writes.
 */
async function isAuthoredPackage(dir: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(dir, "package.json"), "utf8")) as Record<string, unknown>
    return Object.keys(pkg).some((key) => key !== "type")
  } catch {
    return false
  }
}

/** Directory names never worth descending into while hunting for a Next dist dir. */
const EXCLUDED_DIST_DIR_NAMES = new Set(["node_modules", ".git", "public"])

/**
 * Directory names a Next dist-dir scan may TEST but never enters (codex
 * round 59): `distDir: "out"` is a valid setting for a server build, whose
 * `out/BUILD_ID` and `out/required-server-files.json` have to be seen, while
 * an export's `out/` is a tree of pages worth no descent at all.
 */
const NO_DESCENT_DIST_DIR_NAMES = new Set(["out"])

/**
 * Directory names never worth descending into while hunting for a framework's
 * build output.
 *
 * Shorter than {@link EXCLUDED_DIST_DIR_NAMES} by `out`: an `out/` directory
 * means something specific to Next and nothing at all to the others, so a
 * React Router build configured to land there stays findable.
 */
const EXCLUDED_OUTPUT_DIR_NAMES = new Set(["node_modules", ".git", "public"])

async function listDirs(p: string, excluded: Set<string>): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(p)
  } catch {
    return []
  }
  const dirs: string[] = []
  for (const name of names) {
    if (excluded.has(name)) continue
    if (await isRealDir(join(p, name))) dirs.push(name)
  }
  return dirs
}

/**
 * How deep the output scans look: a workspace app two segments down
 * (`apps/web`) with a custom nested output dir two segments below that
 * (`build/next`, `dist/rr`). Depth 3 covered either alone and missed the
 * two together, so such a build fell through to static publishing (codex
 * round 31).
 */
const MAX_SCAN_DEPTH = 4

/**
 * Every directory under `checkoutRoot` down to {@link MAX_SCAN_DEPTH},
 * shallowest level first, as paths relative to the root. Names in
 * `excluded` are neither listed nor entered.
 */
async function walkDirs(
  checkoutRoot: string,
  excluded: Set<string>,
  base = "",
  noDescent: Set<string> = new Set(),
  stopAtPackages = false,
): Promise<string[]> {
  const found: string[] = []
  let level = (await listDirs(join(checkoutRoot, base), excluded)).map((name) => join(base, name))
  for (let depth = 1; depth <= MAX_SCAN_DEPTH && level.length > 0; depth++) {
    // A nested authored package is another app (codex round 63): when the
    // root package is the target, its output is neither a candidate nor a
    // place to look.
    if (stopAtPackages) {
      const own: string[] = []
      for (const rel of level) if (!(await isAuthoredPackage(join(checkoutRoot, rel)))) own.push(rel)
      level = own
    }
    found.push(...level)
    if (depth === MAX_SCAN_DEPTH) break
    const next: string[] = []
    for (const rel of level) {
      if (noDescent.has(basename(rel))) continue
      for (const name of await listDirs(join(checkoutRoot, rel), excluded)) next.push(join(rel, name))
    }
    level = next
  }
  return found
}

/**
 * The one scan every framework's finder runs: the preferred name first,
 * then every directory {@link walkDirs} lists, shallowest first, each
 * handed to `qualifies`, which answers what that framework wants to know
 * about it.
 *
 * `within` is the target (codex rounds 34, 36 and 63): a directory to look
 * inside and nowhere else; `null` for the root package, whose scan stops at
 * every nested authored package (another app, whatever it built); or
 * `undefined` for no target at all, the whole checkout (an adapter asked
 * directly, which only tests do).
 *
 * The preferred name is checked first so the answer never depends on
 * directory-listing order when more than one candidate would qualify.
 */
async function scanForOutputDir<T>(
  checkoutRoot: string,
  preferred: string,
  qualifies: (rel: string) => Promise<T | null>,
  excluded: Set<string> = EXCLUDED_OUTPUT_DIR_NAMES,
  within: string | null | undefined = undefined,
  noDescent: Set<string> = new Set(),
): Promise<T | null> {
  // Inside the target app and nowhere else, when the caller named one
  // (codex round 34, narrowed in round 36): its own preferred name, then
  // everything under it. Falling back to the whole checkout found a
  // SIBLING app's output once the target had none of this framework's, and
  // since the adapters run Next, then Nuxt, then React Router, a Nuxt or
  // React Router target beside a Next app was deployed as that Next app.
  // With no target (the root's own package owns the configured output dir)
  // the whole checkout is scanned in the usual order.
  const candidates =
    within === undefined || within === null
      ? [preferred, ...(await walkDirs(checkoutRoot, excluded, "", noDescent, within === null))]
      : [join(within, preferred), ...(await walkDirs(checkoutRoot, excluded, within, noDescent))]
  for (const rel of candidates) {
    if (!(await isRealDir(join(checkoutRoot, rel)))) continue
    const found = await qualifies(rel)
    if (found !== null) return found
  }
  return null
}

/** `rel` (relative to `checkoutRoot`) has BOTH files every non-export Next build writes to its own dist dir. */
async function isNextDistDir(checkoutRoot: string, rel: string): Promise<boolean> {
  return (
    (await isFile(join(checkoutRoot, rel, "BUILD_ID"))) &&
    (await isFile(join(checkoutRoot, rel, "required-server-files.json")))
  )
}

/**
 * Finds a Next.js build's dist directory (codex round 4, Fix 4).
 *
 * `next.ts` used to check only the hard-coded `.next/BUILD_ID`, so a
 * checkout with a custom `distDir` in `next.config` (`distDir: "build"`)
 * fell through to static publishing and failed to detect a server build at
 * all. This scans instead, for the two files every non-export Next build
 * writes TOGETHER, only inside its own dist dir: `BUILD_ID` and
 * `required-server-files.json`. Either alone is not enough — a stale
 * `BUILD_ID` can survive a switch to `output: "export"`, and only the pair
 * together is specific to a server-capable build.
 *
 * Scans depth 1 to 4 under `checkoutRoot`, skipping `node_modules`,
 * `.git` and `public`, and testing `out` without entering it (codex round
 * 59: `distDir: "out"` is a valid server build) — none of those is worth
 * descending into, and
 * `node_modules` alone can hold thousands of directories worth walking into
 * for nothing. `.next` is checked FIRST and preferred when it qualifies,
 * since that is what nearly every checkout uses and the answer should not
 * depend on directory-listing order when more than one candidate exists.
 *
 * Returns the dist dir as a path relative to `checkoutRoot` (`.next`,
 * `build`, `build/next`, …), or `null` when nothing qualifies.
 */
export async function findNextDistDir(checkoutRoot: string, within?: string | null): Promise<string | null> {
  return scanForOutputDir(
    checkoutRoot,
    ".next",
    async (rel) => ((await isNextDistDir(checkoutRoot, rel)) ? rel : null),
    EXCLUDED_DIST_DIR_NAMES,
    within,
    NO_DESCENT_DIST_DIR_NAMES,
  )
}

/** Where a React Router framework-mode build landed, and which file is its server bundle. */
export interface ReactRouterBuild {
  /** The build directory, relative to the checkout root (`build`, `dist`, `out/rr`, …). */
  dir: string
  /** The server bundle's own file name, directly under `<dir>/server/`. */
  serverFile: string
}

/**
 * The one server bundle directly under `serverDir`, or `null`.
 *
 * `index.js` is the default `serverBuildFile` and wins whenever it is there.
 * Otherwise a single `.js`, `.mjs` or `.cjs` file is taken as the configured one. Two
 * or more, with no `index.js` to prefer, is not a guess worth making: the
 * recorded start command would ENOENT or boot the wrong file on every cold
 * start, so the directory simply does not qualify.
 */
async function soleServerBundle(serverDir: string): Promise<string | null> {
  if (await isFile(join(serverDir, "index.js"))) return "index.js"
  let names: string[]
  try {
    names = await readdir(serverDir)
  } catch {
    return null
  }
  const bundles: string[] = []
  for (const name of names) {
    // `.cjs` too: `serverModuleFormat: "cjs"` names its bundle that way
    // (codex round 23).
    if (!/\.(?:js|mjs|cjs)$/.test(name)) continue
    if (await isFile(join(serverDir, name))) bundles.push(name)
  }
  return bundles.length === 1 ? (bundles[0] ?? null) : null
}

/**
 * Finds a React Router framework-mode build (codex round 20, item 2).
 *
 * `react-router.ts` used to hard-code `build/server/index.js` and
 * `build/client/`, so a project whose `react-router.config` sets
 * `buildDirectory` or `serverBuildFile` was not recognised at all — no server
 * build was found and the deployment fell through to static publishing.
 *
 * The markers are the pair a framework-mode build always writes together: a
 * `client/` directory and a `server/` directory holding exactly one bundle.
 * Both, not either — a lone `client/` or `server/` directory is a common
 * enough name in a repo that either one alone would match something that is
 * not a build at all.
 *
 * Scans depth 1 to 4 under `checkoutRoot`, skipping `node_modules`,
 * `.git` and `public`, and prefers `build` (the default) when it qualifies.
 */
export async function findReactRouterBuildDir(
  checkoutRoot: string,
  within?: string | null,
): Promise<ReactRouterBuild | null> {
  return await scanForOutputDir(
    checkoutRoot,
    "build",
    async (rel) => {
      const dir = join(checkoutRoot, rel)
      if (!(await isDir(join(dir, "client")))) return null
      if (!(await isDir(join(dir, "server")))) return null
      const serverFile = await soleServerBundle(join(dir, "server"))
      return serverFile === null ? null : { dir: rel, serverFile }
    },
    EXCLUDED_OUTPUT_DIR_NAMES,
    within,
  )
}

/**
 * Finds a Nitro server build's output directory (codex round 20, item 3).
 *
 * `nuxt.ts` used to hard-code `.output`, so a project whose Nitro config sets
 * `output.dir` was not recognised as a server build and fell through to
 * static publishing.
 *
 * The markers are the pair Nitro writes together: `server/index.mjs` and a
 * `public/` directory. Both, not either — `server/index.mjs` on its own is a
 * plausible file name in a source tree, and a `public/` directory is an
 * ordinary thing for a repo to have.
 *
 * Scans depth 1 to 4 under `checkoutRoot`, skipping `node_modules`,
 * `.git` and `public`, and prefers `.output` (the default) when it qualifies.
 * Returns the output dir relative to `checkoutRoot`, or `null`.
 */
export async function findNitroOutputDir(checkoutRoot: string, within?: string | null): Promise<string | null> {
  return await scanForOutputDir(
    checkoutRoot,
    ".output",
    async (rel) => {
      const dir = join(checkoutRoot, rel)
      if (!(await isFile(join(dir, "server", "index.mjs")))) return null
      if (!(await isDir(join(dir, "public")))) return null
      return rel
    },
    EXCLUDED_OUTPUT_DIR_NAMES,
    within,
  )
}

/**
 * Where a Next `output: "export"` landed: a directory named `out` holding
 * both export markers (`_next/` and `index.html`), the root's first, then
 * the same walk as the other scans, so a workspace app's `apps/web/out` is
 * found (codex round 30: only the root `out` was checked, so an exported
 * workspace app whose `.next` was found was recorded as a server and
 * `next start` refused it). Relative to `checkoutRoot`, or `null`.
 */
export async function findNextExportDir(checkoutRoot: string, within?: string | null): Promise<string | null> {
  return scanForOutputDir(
    checkoutRoot,
    "out",
    async (rel) => {
      // The platform's own separator (codex round 50): `join` writes
      // backslashes on Windows, and a split on `/` rejected every workspace
      // export there.
      if (basename(rel) !== "out") return null
      const complete =
        (await isDir(join(checkoutRoot, rel, "_next"))) && (await isFile(join(checkoutRoot, rel, "index.html")))
      return complete ? rel : null
    },
    EXCLUDED_OUTPUT_DIR_NAMES,
    within,
  )
}

export {
  EXCLUDED_OUTPUT_DIR_NAMES,
  dependsOn,
  dependsOnAt,
  isAuthoredPackage,
  isDir,
  isFile,
  owningPackageDir,
  walkDirs,
}
