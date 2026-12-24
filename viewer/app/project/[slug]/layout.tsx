import type { ReactNode } from "react"
import { LastScreenProvider } from "../last-screen"

export default function ProjectLayout({ children }: { children: ReactNode }) {
  return <LastScreenProvider>{children}</LastScreenProvider>
}
