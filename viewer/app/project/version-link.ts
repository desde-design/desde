interface LinkedVersion {
  id: string
  branch: string
  owner: { name: string }
}

const plain = (text: string): string =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 60)
    .replace(/^-+|-+$/g, "")

/**
 * A link people can read: `/project/checkout/mo-feature-x-<id>`. Only the id
 * at the end is used, so a link still works after the branch or the person is
 * renamed.
 */
export function versionHref(slug: string, version: LinkedVersion): string {
  const name = plain(`${version.owner.name}-${version.branch}`)
  return `/project/${encodeURIComponent(slug)}/${name ? `${name}-` : ""}${version.id}`
}

export function versionIdFromLink(segment: string): string | null {
  return /(?:^|-)([a-z0-9]{16})$/.exec(segment)?.[1] ?? null
}
