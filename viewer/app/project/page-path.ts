import { CAPABILITY_SEGMENT } from "../../server/serve/prototype-capability-path"

/** A prototype that writes its query again spells `~` as `%7E`. */
const KEY = new RegExp(`^(~|%7e)${CAPABILITY_SEGMENT.slice(1)}=`, "i")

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
  const shared = /^(https?:\/\/[^/]+)?\/p\//.test(first)
  const path = (shared ? url.pathname.replace(/^\/p\/[^/]+(\/~c\/[^/]+)?(?=\/|$)/, "") : url.pathname) || "/"
  const query = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "" && !KEY.test(part))
    .join("&")
  return `${path}${query ? `?${query}` : ""}${url.hash}`
}

/**
 * Where to load the frame so it opens on `path`, with the key `first` carries.
 * Only for a prototype with an address of its own. The path comes from the
 * prototype, so it goes behind that address and can't replace it.
 */
export function addressOfPage(first: string, path: string): string {
  const start = new URL(first)
  const url = new URL(`${start.origin}${path}`)
  url.search = [start.search.slice(1), url.search.slice(1)].filter((part) => part !== "").join("&")
  return url.href
}
