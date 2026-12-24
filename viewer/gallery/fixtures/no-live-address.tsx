import { NoLiveAddress } from "../../app/project/[slug]/no-live-address"
import type { SurfaceEntry } from "@/components/gallery/types"

export const NO_LIVE_ADDRESS_SURFACE: SurfaceEntry = {
  id: "no-live-address",
  title: "Unpushed work: no address of its own",
  kind: "page",
  sourceFile: "viewer/app/project/[slug]/no-live-address.tsx",
  states: [
    {
      id: "no-live-address/default",
      label: "Every prototype shares one address here",
      render: () => <NoLiveAddress projectId="p1" slug="ai-gateway" branch="feature-x" rendered="no-address" />,
    },
  ],
}
