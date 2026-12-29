import type { Request } from "express"
import { effectiveServeDomain, type ViewerConfig } from "../config"
import { buildHostAllowlist, isAllowedHost } from "./host-allowlist"
import { LOOPBACK_HOSTS, resolveOrigins, SHELL_ORIGIN_HEADER } from "./prototype-origin-resolve"

/**
 * `scheme://host[:port]` for a URL string, or `null` when it does not parse.
 *
 * Built from `protocol` + `host` rather than read off `URL.origin`, which
 * answers the string `"null"` for a non-special scheme — a value that would
 * then have to be special-cased on both sides of the comparison. `URL.host`
 * already drops a scheme-default port, so `http://localhost:80` and
 * `http://localhost` normalize to the same string, in the set and in the
 * header alike.
 */
function normalizeOrigin(value: string): string | null {
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}`
  } catch {
    return null
  }
}

/**
 * The closed set of shell origins this route will believe: the three
 * loopback spellings on the port this process listens on, plus the
 * configured public origin.
 *
 * The scheme is always `publicUrl`'s. There is no reliable scheme on the
 * request behind a proxy, and taking it from the header would let a caller
 * choose one — which matters, because `loopback-listeners.ts` refuses to
 * pair an `https:` shell with a listener (an http frame inside an https page
 * is blocked as mixed content, silently).
 *
 * Built once per app, from the same `config` the Host allowlist is built
 * from.
 */
export function acceptableShellOrigins(config: { publicUrl: string; port: number }): ReadonlySet<string> {
  const set = new Set<string>()
  const publicUrl = normalizeOrigin(config.publicUrl)
  if (publicUrl) set.add(publicUrl)
  const url = new URL(config.publicUrl)
  const scheme = url.protocol
  // A `.localhost` public host without an explicit port is admitted by the
  // Host allowlist on the config port too (`host-allowlist.ts` treats it as
  // local), so the shell origin the page then states carries that port and
  // must be acceptable here as well (final review, P2). Same widening, same
  // reason: the two must agree on what the shell is.
  if (url.hostname.toLowerCase().endsWith(".localhost")) {
    const candidate = normalizeOrigin(`${scheme}//${url.hostname.toLowerCase()}:${config.port}`)
    if (candidate) set.add(candidate)
  }
  // Docker can publish another port than the one this process listens on. The
  // Host allowlist then takes each local name with that port, so this does too:
  // the page can't be opened when its own address is refused here.
  const ports = [`:${config.port}`]
  if ((LOOPBACK_HOSTS as readonly string[]).includes(url.hostname)) ports.push(url.port ? `:${url.port}` : "")
  for (const spelling of LOOPBACK_HOSTS) {
    // `LOOPBACK_HOSTS` already spells IPv6 bracketed (`[::1]`), which is the
    // only form a URL parses.
    for (const port of ports) {
      const candidate = normalizeOrigin(`${scheme}//${spelling}${port}`)
      if (candidate) set.add(candidate)
    }
  }
  return set
}

/**
 * Parses and validates `X-Viewer-Shell-Origin` against the closed set, the
 * same way for both routes below. `ok: false` means "answer 400 with
 * `UNEXPECTED_SHELL_ORIGIN` and go no further" — the header is a statement
 * about the REQUEST, so this always runs before any project lookup.
 */
export function readStatedShellOrigin(
  req: Pick<Request, "get">,
  acceptableOrigins: ReadonlySet<string>,
): { ok: true; origin: string | null } | { ok: false } {
  const stated = req.get(SHELL_ORIGIN_HEADER)
  if (stated === undefined) return { ok: true, origin: null }
  const normalized = normalizeOrigin(stated)
  if (normalized === null || !acceptableOrigins.has(normalized)) return { ok: false }
  return { ok: true, origin: normalized }
}

/** Which kind of address prototypes get, for the address the person opened Desde at. */
export function createRequestAddress(deps: {
  config: ViewerConfig
  allowAnyLoopbackPort?: boolean
}): (req: Pick<Request, "get" | "headers">) => ReturnType<typeof resolveOrigins> {
  const { config } = deps
  const allowlist = buildHostAllowlist(config, { allowAnyLoopbackPort: deps.allowAnyLoopbackPort })
  const shellOrigins = acceptableShellOrigins(config)
  return (req) => {
    // The project page asks from inside, as 127.0.0.1. It states the address the
    // person opened, and only this server's own addresses are accepted.
    const stated = readStatedShellOrigin(req, shellOrigins)
    const host = stated.ok && stated.origin !== null ? new URL(stated.origin).host : req.headers.host
    return resolveOrigins({
      requestHost: host,
      hostAllowed: isAllowedHost(allowlist, host, effectiveServeDomain(config)),
      hostIsPrototype: false,
      publicUrl: config.publicUrl,
      serveDomain: config.serveDomain,
      localServeDomain: config.localServeDomain,
      loopbackAvailable: config.loopbackAvailable,
      prototypeOrigin: config.prototypeOrigin,
      loopbackBindAllInterfaces: config.loopbackBindAllInterfaces,
    })
  }
}
