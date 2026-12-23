import { createHmac, timingSafeEqual } from "node:crypto"

export const VERSION_KEY_TTL_MS = 12 * 60 * 60 * 1000
const DOMAIN = "desde-viewer/working-version-key/v1"
const SHAPE = /^([0-9a-z]{1,12})\.([A-Za-z0-9_-]{1,64})\.([A-Za-z0-9_-]{43})$/

function sign(secret: string, versionId: string, userId: string, exp: string): string {
  return createHmac("sha256", secret).update([DOMAIN, versionId, userId, exp].join("\n")).digest("base64url")
}

/**
 * Says which signed-in person opened a working version. It carries the person,
 * so each request can check that person's access as it is now.
 */
export function mintVersionKey(args: { secret: string; versionId: string; userId: string; now?: number }): string {
  const exp = Math.floor(((args.now ?? Date.now()) + VERSION_KEY_TTL_MS) / 1000).toString(36)
  return `${exp}.${args.userId}.${sign(args.secret, args.versionId, args.userId, exp)}`
}

/** The person, and whether the key ran out. Null when the key is wrong or for another version. */
export function readVersionKey(args: {
  secret: string
  versionId: string
  key: string
  now?: number
}): { userId: string; expired: boolean } | null {
  const match = SHAPE.exec(args.key)
  if (!match) return null
  const [, exp = "", userId = "", signature = ""] = match
  const expected = Buffer.from(sign(args.secret, args.versionId, userId, exp))
  const given = Buffer.from(signature)
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
  return { userId, expired: Number.parseInt(exp, 36) * 1000 <= (args.now ?? Date.now()) }
}
