import { lstat, readdir } from "node:fs/promises"
import { join, sep } from "node:path"
import { EXCLUDED_OUTPUT_DIR_NAMES, isFile, walkDirs } from "./fs-probe"

/**
 * Finding the finished site when the project does not name its output folder.
 *
 * The question is what the BUILD made, so the folders are listed before it
 * runs and compared after. Looking only at the end would offer source: a Vite
 * app's own `index.html` is a page too, and publishing it shows a blank
 * screen with no error to explain it.
 *
 * It never guesses. One answer is used; several is a failed deployment that
 * names them, because the wrong site going live says nothing at all.
 */

/** Folders that hold an `index.html` and are never the site: test reports and frameworks' scratch copies. */
const NOT_THE_SITE = [
  "coverage",
  "playwright-report",
  ".svelte-kit",
  ".next",
  ".nuxt",
  ".angular",
  ".cache",
  ".turbo",
]

/** `public` is a site too (Gatsby, Hugo), which the framework scans never look for. */
const SKIPPED = new Set([...EXCLUDED_OUTPUT_DIR_NAMES, ...NOT_THE_SITE])
SKIPPED.delete("public")

/** Where build tools usually write. Settles it when a build made other pages as well, such as a component library's. */
const USUAL_NAMES = new Set(["dist", "build", "out", "public", "_site", "www"])

/** The repository's own top folder, as a key. */
const ROOT = ""

/** When a folder's `index.html`, and the newest file anywhere in it, last changed. */
export interface SiteFolderTimes {
  page: number
  /** `null` for source, where a changed file says nothing: see {@link isSource}. */
  newest: number | null
}

export type SiteFolderList = Map<string, SiteFolderTimes>

/** A package, the repository itself, or `src`: builds write inside these without making them the site. */
async function isSource(checkoutRoot: string, dir: string): Promise<boolean> {
  return dir === ROOT || dir.split(sep).includes("src") || (await isFile(join(checkoutRoot, dir, "package.json")))
}

async function newestFile(dir: string): Promise<number> {
  let newest = 0
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    const changed = entry.isDirectory() ? await newestFile(full) : (await lstat(full)).ctimeMs
    newest = Math.max(newest, changed)
  }
  return newest
}

/**
 * Every folder with an `index.html` directly inside. Times are `ctime`, not
 * `mtime`: a copy that keeps the original's dates still gets a new one.
 */
export async function listSiteFolders(checkoutRoot: string): Promise<SiteFolderList> {
  const found: SiteFolderList = new Map()
  for (const dir of [ROOT, ...(await walkDirs(checkoutRoot, SKIPPED))]) {
    const page = await lstat(join(checkoutRoot, dir, "index.html")).catch(() => null)
    if (!page?.isFile()) continue
    const newest = (await isSource(checkoutRoot, dir)) ? null : await newestFile(join(checkoutRoot, dir))
    found.set(dir, { page: page.ctimeMs, newest })
  }
  return found
}

const isInside = (dir: string, parent: string) => dir.startsWith(parent + sep)

export interface SiteFolders {
  /** Outermost folders only: a page inside a site is a page of that site. */
  folders: string[]
  /** The site is the repository itself, which is never published. */
  atRoot: boolean
}

/**
 * The site folders the build made. A page it wrote counts first. Failing that,
 * a committed page it wrote files beside: a plain HTML site whose build only
 * adds the stylesheet.
 */
export async function findSiteFolders(checkoutRoot: string, before: SiteFolderList): Promise<SiteFolders> {
  const after = [...(await listSiteFolders(checkoutRoot))]
  const changed = (what: keyof SiteFolderTimes) =>
    after.filter(([dir, times]) => times[what] !== null && before.get(dir)?.[what] !== times[what]).map(([dir]) => dir)
  const pages = changed("page")
  const made = pages.length > 0 ? pages : changed("newest")
  const folders = made.filter((dir) => dir !== ROOT && !made.some((other) => other !== ROOT && isInside(dir, other)))
  return { folders: folders.sort(), atRoot: made.includes(ROOT) }
}

/** The one folder to publish, or `null` when that is not certain. */
export function pickSiteFolder(folders: string[]): string | null {
  if (folders.length === 1) return folders[0]
  const usual = folders.filter((dir) => USUAL_NAMES.has(dir.split(sep)[0]))
  return usual.length === 1 ? usual[0] : null
}
