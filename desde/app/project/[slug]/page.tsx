import type { Metadata } from "next"
import { linkTitle, OpenLink } from "./open-link"

interface Props {
  params: Promise<{ slug: string }>
  searchParams: Promise<{ deployment?: string | string[] }>
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  return linkTitle((await params).slug)
}

/** The project's own link. It always opens the last build of the main branch (X31). */
export default async function ProjectPage({ params, searchParams }: Props) {
  return <OpenLink slug={(await params).slug} deployment={(await searchParams).deployment} />
}
