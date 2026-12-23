import { CAPABILITY_SEGMENT } from "../../server/serve/prototype-capability-path"

/**
 * The page inside the prototype, as its own path. The address of the frame
 * also holds the key that opens the prototype, and that must not be on screen.
 */
export function pagePath(address: string): string | null {
  if (!/^https?:/.test(address) || !URL.canParse(address)) return null
  const url = new URL(address)
  const path = url.pathname.replace(/^\/p\/[^/]+(\/~c\/[^/]+)?(?=\/|$)/, "") || "/"
  const query = url.search
    .slice(1)
    .split("&")
    .filter((part) => part !== "" && !part.startsWith(`${CAPABILITY_SEGMENT}=`))
    .join("&")
  return `${path}${query ? `?${query}` : ""}${url.hash}`
}
