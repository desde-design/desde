import type { ReactNode } from "react"
import { FollowLaptopProvider } from "../follow-laptop"
import { LastScreenProvider } from "../last-screen"

export default function ProjectLayout({ children }: { children: ReactNode }) {
  return (
    <LastScreenProvider>
      <FollowLaptopProvider>{children}</FollowLaptopProvider>
    </LastScreenProvider>
  )
}
