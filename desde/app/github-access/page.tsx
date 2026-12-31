import type { Metadata } from "next"
import { ACCOUNT_PARAM, CHECK_PARAM, parseAccountParam } from "../github-access-flow"
import { GithubAccess } from "./github-access"

export const metadata: Metadata = { title: "GitHub access" }

/** Where a trip to GitHub ends, in the tab that GitHub was opened in. */
export default async function GithubAccessPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  return <GithubAccess goOn={params[CHECK_PARAM] === "1"} installationId={parseAccountParam(params[ACCOUNT_PARAM])} />
}
