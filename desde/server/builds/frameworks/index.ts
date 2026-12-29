import { join } from "node:path"
import { NEXT_ADAPTER } from "./next"
import { NUXT_ADAPTER } from "./nuxt"
import { REACT_ROUTER_ADAPTER } from "./react-router"
import { EXCLUDED_OUTPUT_DIR_NAMES, isAuthoredPackage, owningPackageDir, walkDirs } from "./fs-probe"
import { findSiteFolders, pickSiteFolder, type SiteFolderList } from "./site-folder"
import type { BuildShape, BuildTarget, FrameworkAdapter } from "./types"

export type { BuildShape, BuildTarget, FrameworkAdapter } from "./types"

/** In order asked. */
export const ADAPTERS: FrameworkAdapter[] = [NEXT_ADAPTER, NUXT_ADAPTER, REACT_ROUTER_ADAPTER]

/** Enough to recognise the right one; the email and the banner are one line each. */
const MAX_NAMED_FOLDERS = 4

function listFolders(folders: string[]): string {
  const named = folders.slice(0, MAX_NAMED_FOLDERS).join(", ")
  const more = folders.length - MAX_NAMED_FOLDERS
  return more > 0 ? `${named} and ${more} more` : named
}

/**
 * What a finished build produced. `outputDir` is the project's setting; empty
 * means nobody named a folder, and `before` (what `listSiteFolders` saw before
 * the build) is then what tells the build's pages from the repository's own.
 * An empty `before` counts every page, for a project with nothing to build.
 */
export async function inspectBuild(
  checkoutRoot: string,
  outputDir: string,
  adapters: FrameworkAdapter[] = ADAPTERS,
  before: SiteFolderList = new Map(),
): Promise<BuildShape> {
  if (outputDir === "") return findBuild(checkoutRoot, adapters, before)
  // The configured output dir says which app the prototype is: its owning
  // package is where every adapter looks first (codex round 34).
  const target: BuildTarget = { within: await owningPackageDir(checkoutRoot, outputDir, { self: true }) }
  return (
    (await askAdapters(checkoutRoot, adapters, target)) ?? {
      kind: "static",
      outputDir,
      reason: "No framework recognised; using the configured output folder",
    }
  )
}

async function askAdapters(
  checkoutRoot: string,
  adapters: FrameworkAdapter[],
  target: BuildTarget,
): Promise<BuildShape | null> {
  for (const adapter of adapters) {
    const shape = await adapter.inspectBuild(checkoutRoot, target)
    if (shape) return shape
  }
  return null
}

/**
 * No folder was named. The root's own app answers first, as it does for a
 * project that names a folder at the root. Otherwise every workspace package
 * is asked, and every page the build made is looked at, and there has to be
 * exactly one answer between them.
 */
async function findBuild(
  checkoutRoot: string,
  adapters: FrameworkAdapter[],
  before: SiteFolderList,
): Promise<BuildShape> {
  const rootApp = await askAdapters(checkoutRoot, adapters, { within: null })
  if (rootApp) return rootApp

  const apps = new Map<string, BuildShape>()
  for (const dir of await walkDirs(checkoutRoot, EXCLUDED_OUTPUT_DIR_NAMES)) {
    if (!(await isAuthoredPackage(join(checkoutRoot, dir)))) continue
    const shape = await askAdapters(checkoutRoot, adapters, { within: dir })
    if (shape) apps.set(dir, shape)
  }

  const site = await findSiteFolders(checkoutRoot, before)
  // A recognised app has already said which of its own folders counts.
  const folders = site.folders.filter((dir) => ![...apps.keys()].some((app) => dir.startsWith(join(app, "/"))))

  if (apps.size === 1 && folders.length === 0) return [...apps.values()][0]
  const picked = apps.size === 0 ? pickSiteFolder(folders) : null
  if (picked !== null) return { kind: "static", outputDir: picked, reason: "found automatically" }

  const candidates = [...apps.keys(), ...folders].sort()
  if (candidates.length > 0) {
    return {
      kind: "unsupported",
      reason: `More than one folder could be the finished site: ${listFolders(candidates)}. Set Output folder in Repository settings to the right one.`,
    }
  }
  return {
    kind: "unsupported",
    reason: site.atRoot
      ? "The site is at the top of the repository, and only a folder inside it can be published. Move the site into a folder of its own, then set Output folder in Repository settings to that folder."
      : "The build did not make a folder with an index.html in it. Check the build command, or set Output folder in Repository settings if the site is somewhere else.",
  }
}
