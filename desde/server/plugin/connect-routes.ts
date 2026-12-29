import { createHash, randomBytes } from "node:crypto"
import type { Request, Response } from "express"
import type { Handler } from "../shared/handler"
import type { AppDeps } from "../create-app"
import { resolveReadContext } from "../auth/authorize"
import { generateMachineToken } from "../auth/machine-token"
import type { User } from "../shared/storage/types"
import { maySync } from "../drafts/service"

const CODE_TTL_MS = 2 * 60_000
const TOKEN_DAYS = 365
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/

interface Pending {
  userId: string
  challenge: string
  device: string
  expiresAt: number
}

/**
 * Signs a laptop in, so that the plugin there can sync its owner's work.
 *
 * The person approves in the browser, and the plugin swaps a one-time code for
 * a token. The code is useless without the secret only that plugin has, so a
 * link sent by somebody else can't get a token.
 */
export function createConnectHandlers(deps: AppDeps) {
  const pending = new Map<string, Pending>()

  const person = async (req: Request, res: Response): Promise<User | null> => {
    const ctx = await resolveReadContext(deps, req)
    if ("error" in ctx || ctx.scopes !== null || !ctx.user) {
      res.status(401).json({ error: "Sign in required" })
      return null
    }
    return ctx.user
  }

  const account: Handler = async (req, res) => {
    const user = await person(req, res)
    if (user) res.json({ name: user.displayName, canSync: maySync(user) })
  }

  const approve: Handler = async (req, res) => {
    const user = await person(req, res)
    if (!user) return
    const { challenge, device } = (req.body ?? {}) as Record<string, unknown>
    if (typeof challenge !== "string" || !CHALLENGE.test(challenge)) {
      res.status(400).json({ error: "Start again with /desde:connect" })
      return
    }
    if (!maySync(user)) {
      res.status(403).json({ error: "Only editors and admins can sync from Claude Code" })
      return
    }
    for (const [code, entry] of pending) if (entry.expiresAt <= Date.now()) pending.delete(code)
    const code = randomBytes(32).toString("base64url")
    pending.set(code, {
      userId: user.id,
      challenge,
      device: typeof device === "string" ? device.replace(/[^\w .-]/g, "").slice(0, 40) : "",
      expiresAt: Date.now() + CODE_TTL_MS,
    })
    res.json({ code })
  }

  const token: Handler = async (req, res) => {
    const { code, verifier } = (req.body ?? {}) as Record<string, unknown>
    const entry = typeof code === "string" ? pending.get(code) : undefined
    if (typeof code === "string") pending.delete(code)
    const proof = createHash("sha256").update(typeof verifier === "string" ? verifier : "").digest("base64url")
    const user = entry ? await deps.storage.getUser(entry.userId) : null
    if (!entry || entry.expiresAt <= Date.now() || proof !== entry.challenge || !user || !maySync(user)) {
      res.status(400).json({ error: "This approval has expired. Run /desde:connect again" })
      return
    }
    const made = generateMachineToken()
    await deps.storage.createMachineToken({
      id: made.id,
      userId: user.id,
      name: entry.device ? `Claude Code on ${entry.device}` : "Claude Code",
      scopes: ["sync"],
      tokenHash: made.tokenHash,
      expiresAt: new Date(Date.now() + TOKEN_DAYS * 24 * 60 * 60_000).toISOString(),
    })
    res.json({ token: made.token })
  }
  return { account, approve, token }
}
