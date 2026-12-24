import type { Metadata } from "next"
import { cache } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { loadConfig } from "../../../server/config"
import { mintPrototypeCapability } from "../../../server/serve/prototype-capability"
import { shownKey, type Shown } from "../../../server/serve/shown-key"
import { prototypeAnonymouslyReadable } from "../../prototype-origin"
import type { WorkingVersionSummary } from "../working-versions"
import { FirstBuild } from "./first-build"
import { NoLiveAddress } from "./no-live-address"
import {
  findProject,
  internalApiBaseUrl,
  internalPrototypeOriginFetchInit,
  loadProjects,
  projectTitle,
  reviewOriginResolution,
} from "./project-request"
import { FALLBACK_EMBED_ORIGIN, readPrototypeOrigin, type ReviewEmbedOrigin } from "./prototype-origin-response"
import { ReviewShell, type ReviewShellProject } from "./review-shell"

interface OpenVersion {
  version: WorkingVersionSummary
  origin: unknown
  key: string | null
}

/**
 * What a link shows this person, or null for "not found". The page and its
 * title both need it, and it is asked for once.
 *
 * It is asked over HTTP, like everything here: `app/**` is compiled into its
 * own copy of the server's modules, so the services themselves are out of reach.
 */
const loadLink = cache(async (slug: string, branch: string | undefined) => {
  // Not caught: a config that can't be read is a broken server and deserves a
  // 500, not a page that says the project doesn't exist.
  const config = loadConfig()
  const hdrs = await headers()
  // Resolved once, so the origin the server is told and the one the shell
  // compares with can't differ.
  const origins = reviewOriginResolution(config, hdrs.get("host") ?? undefined)
  const ask = (path: string) =>
    fetch(
      `${internalApiBaseUrl(config.port)}/api/v1${path}`,
      internalPrototypeOriginFetchInit(hdrs.get("cookie"), origins.shellOrigin),
    )

  const data = await loadProjects()
  const project = findProject(data?.projects ?? [], slug)
  if (!data || !project) return null
  const query = branch === undefined ? "" : `?branch=${encodeURIComponent(branch)}`
  const shown = await ask(`/projects/${encodeURIComponent(project.id)}/shown${query}`).then(
    async (answer) => (answer.ok ? ((await answer.json()) as Shown) : null),
    () => null,
  )
  if (!shown) return null
  // `false` for an answer without it is the safe direction: it mints a key
  // that nothing needed, where `true` would leave a member's frame without one.
  return { project, shown, origins, config, ask, query, publicLinksEnabled: data.publicLinksEnabled === true }
})

export async function linkTitle(slug: string, branch?: string): Promise<Metadata> {
  return projectTitle((await loadLink(slug, branch))?.project ?? null, branch)
}

/** The page behind a project's link, and with `branch` behind a branch's link. */
export async function OpenLink({
  slug,
  branch,
  deployment,
}: {
  slug: string
  branch?: string
  /** `?deployment={id}`: the link in the email about a failed build. */
  deployment: string | string[] | undefined
}) {
  const link = await loadLink(slug, branch)
  if (!link) notFound()
  const { project, shown, origins, config, ask, query, publicLinksEnabled } = link
  const initialDeploymentId = typeof deployment === "string" ? deployment : null

  const noAddress = <NoLiveAddress projectId={project.id} slug={slug} branch={branch} rendered={shownKey(shown)} />
  if (shown.kind === "no-address") return noAddress
  if (shown.kind === "first-build") {
    return <FirstBuild project={project} state={shown.state} branch={branch} initialDeploymentId={initialDeploymentId} />
  }

  const base = {
    id: project.id,
    slug: project.slug,
    branch,
    shown: shownKey(shown),
    name: project.name,
    access: project.access,
    publicLinksEnabled,
    serveDomain: origins.serveDomain,
    shellOrigin: origins.shellOrigin,
  }
  const embedded = (origin: ReviewEmbedOrigin) =>
    ({
      ...(origin.capabilityRequired === undefined ? {} : { capabilityRequired: origin.capabilityRequired }),
      prototypeOrigin: origin.origin,
      mode: origin.mode,
      serve: origin.serve,
      process: origin.process,
      range: origin.range,
      originReason: origin.reason,
      bridgeAssetPath: origin.bridgeAssetPath,
      deploymentId: origin.deploymentId,
    }) satisfies Partial<ReviewShellProject>

  if (shown.kind === "version") {
    const open = await ask(`/working-versions/${shown.id}`).then(
      async (answer) => (answer.ok ? ((await answer.json()) as OpenVersion) : null),
      () => null,
    )
    if (!open) notFound()
    const origin = readPrototypeOrigin(open.origin)
    if (origin.origin === null) return noAddress
    return (
      <ReviewShell
        key={open.version.id}
        initialDeploymentId={initialDeploymentId}
        project={{ ...base, ...embedded(origin), capability: open.key, version: open.version }}
      />
    )
  }

  // THE authorization point for the capability below: everything above this
  // line is the gate. `GET /api/v1/projects/:id/shown` ran with the caller's
  // forwarded session cookie and named this build, so by here the caller has
  // already been admitted to exactly this build by the ordinary rule. Minting cannot widen that; it re-expresses it as a
  // credential the browser will still send from an opaque origin, which the
  // `SameSite=Lax` cookie will not (security audit finding B1; see
  // `../../prototype-origin.ts` and `server/serve/prototype-capability.ts`).
  //
  // Not minted for an anonymously-readable prototype: its assets need no
  // credential, so a capability would be a short-lived secret protecting
  // something that is not secret. `publicLinksEnabled` is part of that
  // question now (Milestone 2): with the instance-wide kill switch off, a
  // `"public-link"` project's assets need the cookie exactly like any other
  // project's, so it gets a capability minted for it too — the OLD
  // mechanical `access === "public-link"` check would have skipped minting
  // here and sandboxed a member's iframe onto assets that still 404 without
  // the cookie.
  // Minted once the prototype-origin route has said which deployment the frame
  // is about to load (codex round 54): a newer build can become active between
  // the two answers, and a capability minted for the older one is refused by it,
  // with nothing on the page left to notice.

  // Where to embed the prototype from. Over the SAME internal hop the project
  // list came from, and for the same reason: under the custom server, `app/**`
  // is compiled by Next into its own module graph, so the listener registry
  // imported here would be a DIFFERENT instance from the one `server/index.ts`
  // holds. The route is the only way to reach the real one.
  //
  // AFTER the project lookup above, which is the authorization gate: the route
  // runs its own read check with the same forwarded cookie, so this is the
  // second of two independent admissions, not the first.
  //
  // Every failure — network throw, malformed JSON, a body shape this page
  // does not recognise — lands on fallback, and fallback is today's
  // sandboxed same-host embed. A prototype origin is an ENHANCEMENT over
  // that; nothing here is worth failing a review page for.
  //
  // The body is read on a NON-2xx response too, not only `res.ok` ones: the
  // 503 the route answers when the loopback port range is full still has a
  // `reason` worth reading (`readPrototypeOrigin` parses it into `reason:
  // "ports-exhausted"` even though the rest of that body falls back), and
  // every other error shape parses to plain fallback either way.
  let origin: ReviewEmbedOrigin = FALLBACK_EMBED_ORIGIN
  try {
    const res = await ask(`/projects/${encodeURIComponent(project.id)}/prototype-origin${query}`)
    origin = readPrototypeOrigin(await res.json())
  } catch {
    origin = FALLBACK_EMBED_ORIGIN
  }

  // The build the frame loads: the origin route's answer when it named one (a
  // 503 body still names it).
  const deploymentId = origin.deploymentId ?? shown.deploymentId
  const isMain = shown.slug === project.slug
  const capability =
    isMain && prototypeAnonymouslyReadable(project.access, publicLinksEnabled)
      ? null
      : mintPrototypeCapability({ secret: config.sessionSecret, slug: shown.slug, deploymentId })

  return (
    <ReviewShell
      // Keyed on the build: the shell asks the router to refresh when its
      // stream moves to a new one, and a refresh keeps every mounted client
      // state (the project detail, the open builds panel, the live access)
      // unless the element's key changes. With the key, a new build remounts
      // the shell and all of it starts from the new server render (codex round
      // 25). The screen inside the prototype outlives it: see `last-screen.tsx`.
      key={deploymentId}
      initialDeploymentId={initialDeploymentId}
      project={{ ...base, ...embedded(origin), ...(isMain ? {} : { servedAs: shown.slug }), capability }}
    />
  )
}
