import type { Metadata } from "next"
import { cache } from "react"
import { headers } from "next/headers"
import { notFound } from "next/navigation"
import { loadConfig } from "../../../../server/config"
import { versionIdFromLink } from "../../version-link"
import type { WorkingVersionSummary } from "../../working-versions"
import { NoLiveAddress } from "../no-live-address"
import {
  internalApiBaseUrl,
  internalPrototypeOriginFetchInit,
  loadProjects,
  projectTitle,
  resolveReviewProject,
  reviewOriginResolution,
} from "../page"
import { readPrototypeOrigin } from "../prototype-origin-response"
import { ReviewShell } from "../review-shell"

interface OpenVersion {
  projectId: string
  version: WorkingVersionSummary
  origin: unknown
  key: string | null
}

/** The project and the version, or null when this person can't open one of them. Asked once for each request. */
const loadVersion = cache(async (slug: string, link: string) => {
  const versionId = versionIdFromLink(link)
  const data = await loadProjects()
  const resolution = resolveReviewProject(data?.projects ?? [], slug)
  if (versionId === null || resolution.kind === "not-found") return null
  const config = loadConfig()
  const hdrs = await headers()
  const origins = reviewOriginResolution(config, hdrs.get("host") ?? undefined)
  // A request that never gets an answer counts as "not found", as in `loadProjects`.
  const open = await fetch(
    `${internalApiBaseUrl(config.port)}/api/v1/working-versions/${versionId}`,
    internalPrototypeOriginFetchInit(hdrs.get("cookie"), origins.shellOrigin),
  ).then(
    async (answer) => (answer.ok ? ((await answer.json()) as OpenVersion) : null),
    () => null,
  )
  if (open?.projectId !== resolution.project.id) return null
  return { resolution, open, origins, publicLinksEnabled: data?.publicLinksEnabled === true }
})

interface Props {
  params: Promise<{ slug: string; version: string }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, version } = await params
  const found = await loadVersion(slug, version)
  if (!found) return {}
  return projectTitle(found.resolution, { owner: found.open.version.owner.name, branch: found.open.version.branch })
}

/** The project page with one person's working version in the frame. */
export default async function VersionPage({ params }: Props) {
  const { slug, version } = await params
  const found = await loadVersion(slug, version)
  if (!found) notFound()
  const { open, origins, publicLinksEnabled } = found
  const { project } = found.resolution
  const embed = readPrototypeOrigin(open.origin)
  if (embed.origin === null) return <NoLiveAddress slug={slug} />
  return (
    <ReviewShell
      key={open.version.id}
      project={{
        id: project.id,
        slug: project.slug,
        name: project.name,
        access: project.access,
        publicLinksEnabled,
        serveDomain: origins.serveDomain,
        capability: open.key,
        capabilityRequired: embed.capabilityRequired,
        shellOrigin: origins.shellOrigin,
        prototypeOrigin: embed.origin,
        mode: embed.mode,
        serve: embed.serve,
        process: embed.process,
        range: embed.range,
        bridgeAssetPath: embed.bridgeAssetPath,
        deploymentId: embed.deploymentId,
        version: open.version,
      }}
    />
  )
}
