import type { Metadata } from "next"
import { cache } from "react"
import { headers } from "next/headers"
import type { ViewerConfig } from "../../../server/config"
import { effectiveServeDomain, loadConfig } from "../../../server/config"
import { buildHostAllowlist, isAllowedHost } from "../../../server/serve/host-allowlist"
import { resolveOrigins, SHELL_ORIGIN_HEADER, type ResolvedOrigins } from "../../../server/serve/prototype-origin-resolve"

/** What the pages of a project ask the server, and how. */

export interface ProjectSummary {
  id: string
  slug: string
  name: string
  activeDeploymentId: string | null
  access: "all-members" | "invited" | "public-link"
}

/**
 * Base URL for the internal `GET /api/v1/projects` fetch below: loopback,
 * on the SAME port `server/index.ts` already binds the shared Express+Next
 * process to (one `app.listen(config.port, ...)` serves both). Fix round 1
 * (Phase 3b-1 Task 3 review): this used to be built from the inbound
 * `Host`/`X-Forwarded-Proto` headers, which are attacker-controlled — that
 * was already a latent SSRF-shaped bug (an unauthenticated request could be
 * pointed at an attacker-named host), but forwarding the session cookie
 * (below) upgraded it to credential exfiltration: a poisoned `Host` header
 * would have sent the reviewer's `viewer_session` cookie to wherever the
 * attacker named. The target here is always this same process, so it is
 * derived from config instead. Pulled out as a pure function purely for
 * testability (`loadConfig` itself just reads `process.env`, so this needs no
 * request context).
 *
 * "Never trust the request Host" is NOT the general rule this comment used to
 * state, and `reviewShellOrigin` below is the case that distinguishes it. A
 * fetch TARGET built from the Host is unbounded — the attacker names the
 * string, and the cookie goes there. The shell origin is bounded: the request
 * Host is only consulted after `isAllowedHost` has already reduced it to a
 * closed set built from config, so the output is one of at most four fixed
 * strings and a request cannot invent a fifth. The dangerous thing was never
 * reading the Host; it was emitting a value derived from an unchecked one.
 */
export function internalApiBaseUrl(port: number): string {
  return `http://127.0.0.1:${port}`
}

/**
 * `RequestInit` for the internal `GET /api/v1/projects` fetch below,
 * pulled out as a pure function so the cookie-forwarding behavior is
 * testable without a Next.js request context (`headers()` only works
 * inside an actual server-component render). `cookie` is whatever
 * `hdrs.get("cookie")` returned — `null` when the inbound request carried
 * no `Cookie` header at all (an anonymous visitor, or `public-link`
 * access), in which case `headers` is omitted rather than sent as `{
 * cookie: null }`, which `fetch` would stringify into the literal header
 * value `"null"`.
 */
export function internalProjectsFetchInit(cookie: string | null): RequestInit {
  return {
    cache: "no-store",
    ...(cookie ? { headers: { cookie } } : {}),
  }
}

/**
 * `RequestInit` for the internal `GET /api/v1/projects/:id/prototype-origin`
 * fetch below.
 *
 * Two headers, both load-bearing:
 *
 * - `cookie`, for the same reason the projects hop forwards it: the route runs
 *   the caller's own read check, so an unforwarded cookie makes every
 *   signed-in reviewer look anonymous and a private project 404s for its own
 *   members. Omitted entirely when there is none, because `fetch` stringifies
 *   a `null` value into the literal header value `"null"`.
 * - `SHELL_ORIGIN_HEADER`, ALWAYS. This hop's own `Host` is
 *   `127.0.0.1:<config.port>` — never the spelling the reviewer typed — and
 *   the route pairs the prototype's loopback host against the shell's. Pairing
 *   off the hop's Host would put the prototype on `[::1]` for a reviewer on
 *   `localhost`, or hand back the shell's OWN origin for a reviewer on
 *   `127.0.0.1`, which is the single outcome the host flip exists to prevent.
 *   The route refuses any value outside a closed set built from config, so
 *   stating it is a request, not an assertion.
 */
export function internalPrototypeOriginFetchInit(
  cookie: string | null,
  shellOrigin: string,
): RequestInit {
  return {
    cache: "no-store",
    headers: {
      ...(cookie ? { cookie } : {}),
      [SHELL_ORIGIN_HEADER]: shellOrigin,
    },
  }
}

/**
 * The full per-request resolution: `reviewShellOrigin` below reads only its
 * `shellOrigin`, but the review page also needs `serveDomain` (the domain
 * THIS request's subdomain mode actually used, configured or the local
 * derived one) to hand to the shell. See `reviewShellOrigin`'s doc comment
 * for the reasoning behind trusting the request Host at all.
 */
export function reviewOriginResolution(
  config: Pick<
    ViewerConfig,
    "publicUrl" | "port" | "serveDomain" | "localServeDomain" | "loopbackAvailable" | "prototypeOrigin"
  >,
  requestHost: string | undefined,
): ResolvedOrigins {
  const allowlist = buildHostAllowlist(config)
  return resolveOrigins({
    requestHost,
    hostAllowed: isAllowedHost(allowlist, requestHost, effectiveServeDomain(config)),
    hostIsPrototype: false,
    publicUrl: config.publicUrl,
    serveDomain: config.serveDomain,
    localServeDomain: config.localServeDomain,
    loopbackAvailable: config.loopbackAvailable,
    prototypeOrigin: config.prototypeOrigin,
  })
}

/**
 * The origin THIS shell is on for this request.
 *
 * The reviewer's loopback spelling is not knowable at boot — they may type
 * `localhost`, `127.0.0.1` or `[::1]`, and all three reach this process — so
 * it has to come from the request. Trusting the request Host is safe here for
 * a reason that does not generalize: `isAllowedHost` has already compared it
 * against a closed set built from config, and `resolveOrigins` only uses it
 * when that check passed AND `publicUrl` is itself loopback. The output is
 * always one of that closed, config-derived set; a request can only select
 * among it, never add to it. (Not literally "four fixed strings" in every
 * configuration: a loopback `publicUrl` with no explicit port accepts more
 * than one port suffix, so the set can hold more than four entries. See
 * `create-app.ts`'s `resolveShellOriginForRequest` comment.) See
 * `internalApiBaseUrl`'s comment for the case where the same reasoning does
 * NOT hold.
 *
 * `hostIsPrototype` is `false` by construction, not by inspection: a prototype
 * host never reaches this page. `create-app.ts` mounts the prototype-host
 * scope and its API fence ahead of every shell router, and the loopback
 * listener app mounts the same fence, so a request on a prototype origin is
 * refused before it can be routed to a Next page at all.
 */
export function reviewShellOrigin(
  config: Parameters<typeof reviewOriginResolution>[0],
  requestHost: string | undefined,
): string {
  return reviewOriginResolution(config, requestHost).shellOrigin
}

/**
 * Finds the project in the list of projects this person can read.
 *
 * `GET /api/v1/projects` leaves out every project they can't, so one that isn't
 * there and one they may not know about are the same here, and nothing about a
 * project is said before this.
 */
export function findProject(projects: ProjectSummary[], slug: string): ProjectSummary | null {
  return projects.find((p) => p.slug === slug) ?? null
}

/**
 * The projects this person can read. Asked once for each request, although the
 * page and its title both need it.
 *
 * A network-level throw (connection refused, DNS hiccup) is folded into the
 * same `null` as a non-OK response. Both mean "couldn't resolve the project",
 * and a rejection left uncaught would crash the render instead of showing the
 * app's normal not-found page.
 */
export const loadProjects = cache(
  async (): Promise<{ projects: ProjectSummary[]; publicLinksEnabled?: boolean } | null> => {
    const cookie = (await headers()).get("cookie")
    const { port } = loadConfig()
    try {
      const res = await fetch(`${internalApiBaseUrl(port)}/api/v1/projects`, internalProjectsFetchInit(cookie))
      return res.ok ? ((await res.json()) as { projects: ProjectSummary[]; publicLinksEnabled?: boolean }) : null
    } catch {
      return null
    }
  },
)

/** The browser tab. Empty for a link this person can't open, so the tab gives nothing away. */
export function projectTitle(project: ProjectSummary | null, branch?: string): Metadata {
  if (!project) return {}
  return { title: branch === undefined ? project.name : `${project.name} · ${branch}` }
}
