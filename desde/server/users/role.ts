import type { InstanceRole } from "../shared/storage/types"

const ROLES: readonly InstanceRole[] = ["admin", "editor", "viewer"]

export function isInstanceRole(v: unknown): v is InstanceRole {
  return typeof v === "string" && (ROLES as readonly string[]).includes(v)
}

export const ROLE_ERROR = `role must be one of ${ROLES.join(", ")}`
