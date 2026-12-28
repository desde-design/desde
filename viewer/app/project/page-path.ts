import { CAPABILITY_SEGMENT } from "../../server/serve/prototype-capability-path"

/** A prototype that writes its query again spells `~` as `%7E`. */
const KEY = new RegExp(`^(~|%7e)${CAPABILITY_SEGMENT.slice(1)}=`, "i")

/** Desde's part of the path, where prototypes share one address. */
const SHARED_PREFIX = /^\/p\/[^/]+(\/~c\/[^/]+)?(?=\/|$)/
/** Whether a frame that starts at `first` shares its address with other prototypes. */
const isShared = (first: string): boolean => /^(https?:\/\/[^/]+)?\/p\//.test(first)

/**
 * The page inside the prototype, as its own path. The address of the frame
 * also holds the key that opens the prototype, and that must not be on screen.
 *
 * `first` is where the frame starts. It says whether the prototype shares its
 * address with others, and only then is `/p/<name>` Desde's part of the path.
 */
export function pagePath(address: string, first = "/"): string | null {
  if (!/^https?:/.test(address) || !URL.canParse(address)) return null
  const url = new URL(address)
  const path = (isShared(first) ? url.pathname.replace(SHARED_PREFIX, "") : url.pathname) || "/"
  const query = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "" && !KEY.test(part))
    .join("&")
  return `${path}${query ? `?${query}` : ""}${url.hash}`
}

/**
 * Where to load the frame so it opens on `path`, with the key `first` carries.
 * The path comes from the prototype, so it goes behind the prototype's own
 * address and can't replace it. A path that would leave it opens `first`.
 */
export function addressOfPage(first: string, path: string): string {
  // A frame on a shared address may start at a path without a host.
  const here = "http://here.invalid"
  const start = new URL(first, here)
  const url = new URL(`${start.origin}${start.pathname.replace(/\/$/, "")}${path}`)
  if (!url.pathname.startsWith(start.pathname)) return first
  url.search = [start.search.slice(1), url.search.slice(1)].filter((part) => part !== "").join("&")
  return start.origin === here ? url.href.slice(here.length) : url.href
}

/**
 * The page a comment is saved on. The bridge names a page by its path, and on a
 * shared address that path also holds the build and its key. Comments belong to
 * the project (X48), so only the prototype's own part is kept.
 */
export function pageKeyInProject(key: string, first: string): string {
  return isShared(first) ? key.replace(SHARED_PREFIX, "") || "/" : key
}

/** The page at an address of the frame, the way the bridge names it on a comment (`currentPageKey`). */
export function pageKeyOf(address: string): string | null {
  if (!URL.canParse(address)) return null
  const { pathname, hash } = new URL(address)
  return `${pathname}${hash}`
}

/** What the bridge puts before such a page in this frame. `address` is where the frame is now. */
export function framePrefix(address: string, first: string): string {
  if (!isShared(first)) return ""
  const path = URL.canParse(address) ? new URL(address).pathname : ""
  return (SHARED_PREFIX.exec(path) ?? SHARED_PREFIX.exec(first.replace(/^https?:\/\/[^/]+/, "")))?.[0] ?? ""
}
