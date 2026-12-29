import type { Metadata } from "next"
import { ConnectCard } from "./connect-card"

export const metadata: Metadata = { title: "Sign in on a computer" }

export default async function ConnectPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const params = await searchParams
  const text = (name: string): string => {
    const value = params[name]
    return typeof value === "string" ? value : ""
  }
  return (
    <ConnectCard
      challenge={text("challenge")}
      state={text("state")}
      port={Number(text("port"))}
      device={text("device")}
    />
  )
}
