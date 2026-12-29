import { isInstanceRole, ROLE_ERROR } from "../users/role"
import { rotateAllListeners } from "../serve/rotate-listeners"
import type { Handler } from "../shared/handler"
import type { AppDeps } from "../create-app"
import { requireInstanceAdmin } from "../auth/authorize"
import { loadRuntimeConfig, updateRuntimeConfig } from "../runtime-config"
import {
  ALLOW_ANONYMOUS_COMMENTS_KEY,
  ALLOW_PUBLIC_LINKS_KEY,
  getAllowAnonymousComments,
  getAllowPublicLinks,
  invalidateInstanceSettingsCache,
} from "./instance-settings"
import type { DomainRule } from "../shared/storage/types"

// ---------------------------------------------------------------------------
// Domain rules
// ---------------------------------------------------------------------------

const MAX_DOMAIN_CHARS = 253

/**
 * Route-level input shape, distinct from the STORAGE-level normalization
 * `setDomainRule`/`removeDomainRule` already apply (they lowercase
 * internally — see `in-memory-storage.ts`). This rejects a malformed value
 * outright rather than silently normalizing it, so an admin who fat-fingers
 * `Example.com` gets a 400 telling them so instead of a rule that quietly
 * saved as `example.com` with no confirmation of what was stored.
 */
function isValidDomainParam(domain: string): boolean {
  if (domain.length === 0 || domain.length > MAX_DOMAIN_CHARS) return false
  if (domain !== domain.toLowerCase()) return false
  if (domain.includes("@")) return false
  if (!domain.includes(".")) return false
  return true
}

/**
 * What the settings page is told about mail. Never the password.
 *
 * Same discipline as `machine-token.ts`: a credential the server holds is
 * reported as PRESENT, never echoed. There is no read path for it anywhere,
 * so a compromised session cannot lift the SMTP password back out of the
 * instance that stores it.
 */
function emailSettingsView(deps: AppDeps): {
  configured: boolean
  source: "env" | "stored" | null
  host: string | null
  port: number | null
  user: string | null
  from: string | null
  hasPassword: boolean
} {
  const email = deps.config.email
  return {
    configured: email !== null,
    source: deps.config.emailSource,
    host: email?.host ?? null,
    port: email?.port ?? null,
    user: email?.user ?? null,
    from: email?.from ?? null,
    hasPassword: Boolean(email?.pass),
  }
}

/**
 * Email, public links and domain rules. Every address here is for Admins only,
 * and a change also needs a token that may write. `requireInstanceAdmin` in
 * `auth/authorize.ts` says exactly who that is.
 *
 * This file reads and writes the setting for public links, and `canReadProject`
 * enforces it. Both use the one reader in `instance-settings.ts`, so that the
 * page and the rule can't disagree about what a stored value means.
 */
export function createSettingsHandlers(deps: AppDeps) {
  // ---- Settings -----------------------------------------------------------

  const read: Handler = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: false })
    if (!ctx) return
    res.json({
      allowPublicLinks: await getAllowPublicLinks(deps.storage),
      allowAnonymousComments: await getAllowAnonymousComments(deps.storage),
      emailFrom: deps.config.email?.from ?? null,
      email: emailSettingsView(deps),
    })
  }

  const change: Handler = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: true })
    if (!ctx) return

    const { allowPublicLinks, allowAnonymousComments } = (req.body ?? {}) as Record<string, unknown>
    if (allowPublicLinks !== undefined && typeof allowPublicLinks !== "boolean") {
      res.status(400).json({ error: "allowPublicLinks must be a boolean" })
      return
    }
    if (allowAnonymousComments !== undefined && typeof allowAnonymousComments !== "boolean") {
      res.status(400).json({ error: "allowAnonymousComments must be a boolean" })
      return
    }
    if (allowAnonymousComments !== undefined) {
      await deps.storage.setInstanceSetting(
        ALLOW_ANONYMOUS_COMMENTS_KEY,
        String(allowAnonymousComments),
      )
      invalidateInstanceSettingsCache(deps.storage)
    }
    if (allowPublicLinks !== undefined) {
      const before = await getAllowPublicLinks(deps.storage)
      await deps.storage.setInstanceSetting(ALLOW_PUBLIC_LINKS_KEY, String(allowPublicLinks))
      // The cache first, BEFORE the rotation below (codex round 53): while
      // the listeners were closing, an anonymous request could still pass
      // the read gate on the cached `true` and open a fresh listener the
      // rotation's snapshot never saw.
      invalidateInstanceSettingsCache(deps.storage)
      // Anonymous readers of every public-link project may hold a loopback
      // origin with no stream open (codex round 46). Only turning links OFF
      // revokes anyone; turning them on must not spend a slot of a fixed
      // range for every open review (round 47).
      if (before && !allowPublicLinks) await rotateAllListeners(deps)
      // IMMEDIATELY after the write, and before the read below. The reader is
      // cached (`instance-settings.ts`) so that `serve-router.ts` does not hit
      // the database once per prototype asset; this call is what makes the
      // cache correct rather than merely fast. Without it an admin turning
      // public links off would be told, by this route's own response, that
      // they are still on — and every read path would agree with that stale
      // answer for the whole TTL.
      invalidateInstanceSettingsCache(deps.storage)
    }
    // Same shape as the GET, so a client reading either sees one contract.
    res.json({
      allowPublicLinks: await getAllowPublicLinks(deps.storage),
      allowAnonymousComments: await getAllowAnonymousComments(deps.storage),
      emailFrom: deps.config.email?.from ?? null,
      email: emailSettingsView(deps),
    })
  }

  /*
    Mail settings, editable here rather than only through the environment
    (Mo, 2026-08-26: "they should not be sent to any settings config, this
    should be editable in the GUI").

    Three things make this safe to accept over HTTP:

    - It is admin-only with a write scope, like every other mutation here.
    - The password is written to the data directory by the server and is
      never returned. `emailSettingsView` reports `hasPassword`, and that is
      the only thing any client learns about it.
    - The environment still WINS. A deployment that sets `VIEWER_SMTP_HOST`
      cannot have it replaced by this route, which refuses with 409 rather
      than storing settings that `loadConfig` would then ignore. Accepting
      the write and silently not applying it is the worse failure.
  */
  const setEmail: Handler = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: true })
    if (!ctx) return

    if (deps.config.emailSource === "env") {
      res.status(409).json({
        error:
          "This deployment sets its mail server in the environment, so it cannot be changed here.",
      })
      return
    }

    const body = (req.body ?? {}) as Record<string, unknown>
    const str = (v: unknown): string => (typeof v === "string" ? v.trim() : "")
    const host = str(body.host)
    const user = str(body.user)
    const from = str(body.from)
    const pass = typeof body.pass === "string" ? body.pass : ""
    const port = typeof body.port === "number" ? body.port : Number(str(body.port))

    // Every field, not just the host. `loadConfig` treats a partial SMTP
    // record as a hard boot error, so storing one here would leave the next
    // restart refusing to start — a settings form that can brick the server
    // is worse than one that refuses a save.
    const missing = [
      host ? null : "a server address",
      user ? null : "a username",
      from ? null : "a From address",
    ].filter((m): m is string => m !== null)
    if (missing.length > 0) {
      res.status(400).json({ error: `Mail settings need ${missing.join(", ")}.` })
      return
    }
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      res.status(400).json({ error: "Port must be a whole number between 1 and 65535." })
      return
    }

    // An empty password KEEPS the stored one. The form cannot show what is
    // there, so it cannot send it back, and treating blank as "clear it"
    // would wipe the credential every time someone edited the From address.
    const existing = loadRuntimeConfig(deps.config.dataDir).email
    const nextPass = pass !== "" ? pass : (existing?.pass ?? "")
    if (nextPass === "") {
      res.status(400).json({ error: "Mail settings need a password." })
      return
    }

    const next = { host, port, user, pass: nextPass, from }
    updateRuntimeConfig(deps.config.dataDir, { email: next })
    // The running config and the live provider, together. Updating one and
    // not the other is how a save reports success and changes nothing.
    deps.config.email = next
    deps.config.emailSource = "stored"
    deps.email?.reconfigure(next)

    res.json(emailSettingsView(deps))
  }

  /** Turn mail off and forget the credential. */
  const removeEmail: Handler = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: true })
    if (!ctx) return
    if (deps.config.emailSource === "env") {
      res.status(409).json({
        error:
          "This deployment sets its mail server in the environment, so it cannot be changed here.",
      })
      return
    }
    updateRuntimeConfig(deps.config.dataDir, { email: undefined })
    deps.config.email = null
    deps.config.emailSource = null
    deps.email?.reconfigure(null)
    res.json(emailSettingsView(deps))
  }

  // ---- Domain rules -------------------------------------------------------

  const listDomainRules: Handler = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: false })
    if (!ctx) return
    const domainRules = await deps.storage.listDomainRules()
    res.json({ domainRules })
  }

  const setDomainRule: Handler<"domain"> = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: true })
    if (!ctx) return

    const domain = String(req.params.domain)
    if (!isValidDomainParam(domain)) {
      res.status(400).json({
        error: "domain must be lowercase, contain no '@', and include at least one '.'",
      })
      return
    }
    const { role } = (req.body ?? {}) as Record<string, unknown>
    if (!isInstanceRole(role)) {
      res.status(400).json({ error: ROLE_ERROR })
      return
    }

    const rule: DomainRule = await deps.storage.setDomainRule({
      domain,
      role,
      // Ignored by storage on an UPDATE (creation identity survives — see
      // `setDomainRule`'s doc comment); only takes effect the first time
      // this domain is ever set.
      createdByUserId: ctx.user?.id ?? null,
    })
    res.json(rule)
  }

  const removeDomainRule: Handler<"domain"> = async (req, res) => {
    const ctx = await requireInstanceAdmin(deps, req, res, { requireWriteScope: true })
    if (!ctx) return
    await deps.storage.removeDomainRule(String(req.params.domain))
    res.status(204).end()
  }

  return { read, change, setEmail, removeEmail, listDomainRules, setDomainRule, removeDomainRule }
}
