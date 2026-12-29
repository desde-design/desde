import type { ReactNode } from "react"
import { FollowLocalProvider } from "../follow-local"
import { LastScreenProvider } from "../last-screen"

export default function ProjectLayout({ children }: { children: ReactNode }) {
  return (
    <LastScreenProvider>
      <FollowLocalProvider>{children}</FollowLocalProvider>
    </LastScreenProvider>
  )
}
