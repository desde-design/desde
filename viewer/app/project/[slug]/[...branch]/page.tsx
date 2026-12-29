import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { branchFromLink } from "../../../../server/serve/branch-link"
import { linkTitle, OpenLink } from "../open-link"

interface Props {
  params: Promise<{ slug: string; branch: string[] }>
  searchParams: Promise<{ deployment?: string | string[] }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { slug, branch } = await params
  const name = branchFromLink(branch)
  return name === null ? {} : linkTitle(slug, name)
}

/** A branch's link: this person's unpushed work while they have any, and the last build after that. */
export default async function BranchPage({ params, searchParams }: Props) {
  const { slug, branch } = await params
  const name = branchFromLink(branch)
  if (name === null) notFound()
  return <OpenLink slug={slug} branch={name} deployment={(await searchParams).deployment} />
}
