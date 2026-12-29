import type { Metadata } from "next"
import { cache } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { loadConfig } from "../../../server/config"
import { mintPrototypeCapability } from "../../../server/serve/prototype-capability"
import { linkAddress } from "../../../server/branches/link"
import type { Opened } from "../../../server/branches/open"
import { shownKey } from "../../../server/branches/shown-key"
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
import { readPrototypeOrigin, type ReviewEmbedOrigin } from "./prototype-origin-response"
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
  const shown = await ask(linkAddress(project.id, branch)).then(
    async (answer) => (answer.ok ? ((await answer.json()) as Opened) : null),
    () => null,
  )
  if (!shown) return null
  // `false` for an answer without it is the safe direction: it mints a key
  // that nothing needed, where `true` would leave a member's frame without one.
  return { project, shown, origins, config, ask, publicLinksEnabled: data.publicLinksEnabled === true }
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
  const { project, shown, origins, config, ask, publicLinksEnabled } = link
  const initialDeploymentId = typeof deployment === "string" ? deployment : null

  const noAddress = <NoLiveAddress projectId={project.id} slug={slug} />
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
    const open = await ask(`/drafts/${shown.id}`).then(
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

  // Everything above is the gate for the key below: the server answered with
  // this person's own session cookie, and named this build. The key says the
  // same again in a form that the browser still sends from a prototype's frame,
  // which the `SameSite=Lax` cookie is not (see `../../prototype-origin.ts` and
  // `server/serve/prototype-capability.ts`).
  //
  // A prototype that anybody may open needs none. With public links switched
  // off for the whole server, a `"public-link"` project is no such prototype.
  //
  // `readPrototypeOrigin` takes any answer. One that it doesn't know, or that
  // says why there is no address, gives the sandboxed frame on this address.
  const origin = readPrototypeOrigin(shown.origin)

  // The build the frame loads: the one the address is for, when it named one.
  const deploymentId = origin.deploymentId ?? shown.deploymentId
  const isMain = shown.slug === project.slug
  const capability =
    prototypeAnonymouslyReadable(project.access, publicLinksEnabled)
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
