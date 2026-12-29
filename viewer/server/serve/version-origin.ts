import type { Request } from "express"
import type { AppDeps } from "../create-app"
import type { WorkingVersion } from "../storage/types"
import { versionLabel } from "../working-versions/version-id"
import { LOOPBACK_HOSTS, loopbackBindHostFor, type PrototypeOriginResponse } from "./prototype-origin-resolve"
import { bridgeAssetRelPath } from "./serve-router"
import { createRequestAddress } from "./shell-origin"
import { prototypeOriginFor } from "./subdomain"

/** What a laptop gets to look at its own work with. */
export interface PrototypeAddress {
  /** False when every prototype on this server shares one address. Then unpushed work has no page. */
  canShow: boolean
  /** The prototype's own address, without a key in it. Null when there is none to give. */
  address: string | null
}

export function createVersionOrigin(deps: AppDeps) {
  const { config } = deps
  const addressFor = createRequestAddress(deps)

  /** The same answer a build gives, so the review page needs no second way to show one. */
  const originOf = async (req: Request, version: WorkingVersion): Promise<PrototypeOriginResponse> => {
    const at = addressFor(req)
    const common = { deploymentId: version.id, serve: "server" as const, process: deps.runnerLauncher.status(version.id) }
    if (at.mode === "subdomain" && at.serveDomain) {
      const origin = prototypeOriginFor(versionLabel(version.id), at.serveDomain, config.publicUrl)
      return { ...common, mode: "subdomain", origin, capabilityRequired: true }
    }
    if (at.mode !== "loopback" || at.prototypeHost === null) return { ...common, mode: "fallback", origin: null, capabilityRequired: true }
    const listener = await deps.prototypeListeners.ensure(
      { id: version.id, slug: versionLabel(version.id), projectId: version.projectId, serve: "server" },
      { bindHost: loopbackBindHostFor(at.prototypeHost), shellOrigin: at.shellOrigin },
    )
    return {
      ...common,
      mode: "loopback",
      origin: listener.origin,
      capabilityRequired: false,
      range: config.loopbackPortRange,
      bridgeAssetPath: `/${bridgeAssetRelPath(deps.bridgeVersion ?? "dev")}`,
    }
  }

  /**
   * For the owner's own laptop, where Claude reads it. With a fixed port range
   * the host has a random name that opens the prototype to whoever knows it. So
   * that one works like a key, and stays here.
   */
  const addressOf = async (req: Request, version: WorkingVersion): Promise<PrototypeAddress> => {
    const { origin, capabilityRequired } = await originOf(req, version)
    if (origin === null) return { canShow: false, address: null }
    const isPlain = capabilityRequired || (LOOPBACK_HOSTS as readonly string[]).includes(new URL(origin).hostname)
    return { canShow: true, address: isPlain ? origin : null }
  }
  return { originOf, addressOf }
}
