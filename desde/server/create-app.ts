import { createGitHttp } from "./drafts/git-http"
import type { RunnerLauncher } from "./drafts/runner-launcher"
import { createWorkingVersionRoute, type WorkingVersionServeDeps } from "./drafts/serve"
import type { WorkingVersions } from "./drafts/service"
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express"
import type { AssetStore } from "./shared/assets/types"
import type { ViewerConfig } from "./config"
import { effectiveServeDomain } from "./config"
import { createApiRouter } from "./api"
import { createSessionCookieHygiene } from "./auth/session-cookie-hygiene"
import type { ManifestConversion } from "./settings/github-setup-routes"
import type { CommentChangeBus } from "./comments/change-bus"
import type { GithubRuntime } from "./github-runtime"
import type { ReloadableEmailProvider } from "./shared/notify/reloadable-email-provider"
import type { BuildChangeBus } from "./builds/build-change-bus"
import { createErrorHandler } from "./error-handler"
import { buildHostAllowlist, createHostAllowlistMiddleware, isAllowedHost } from "./serve/host-allowlist"
import type { LoopbackListenerRegistry } from "./serve/loopback-listeners"
import {
  composePrototypeHostRegistries,
  createPrototypeHostApiFence,
  createPrototypeHostScope,
  createPrototypeHostTerminalFence,
  createPrototypeOriginMark,
  createPrototypeOriginRegistry,
  createPrototypeRouteWriteRule,
  createServeDomainRegistry,
  type PrototypeHostScopedRequest,
} from "./serve/prototype-host-scope"
import { resolveOrigins } from "./serve/prototype-origin-resolve"
import type { PrototypeProcesses } from "./serve/prototype-processes"
import { createRootAssetFallback } from "./serve/root-asset-fallback"
import { createServeRouter } from "./serve/serve-router"
import { createSubdomainRewrite } from "./serve/subdomain"
import { createApiRateLimit } from "./shared/rate-limit"
import type { StorageAdapter } from "./shared/storage/types"

/**
 * The shell's own `Content-Security-Policy`, on every response that is NOT a
 * `/p/**` prototype response — the dashboard, every API route, every
 * sign-in route.
 *
 * Two directives, both APPENDED onto whatever is already on the response
 * (nothing sets one this early today, but a future addition might) rather
 * than replacing it:
 *
 * - `frame-ancestors 'none'`. Before this, a shell page carried no framing
 *   protection at all: no `X-Frame-Options`, no `frame-ancestors`. A hosted
 *   prototype could `<iframe src="http://localhost:PORT/">` the shell as a
 *   clickjacking surface inside the reviewer's own review page. `frame-src
 *   'none'` on the PROTOTYPE's own CSP stops the prototype nesting a frame
 *   of ITS OWN, which is a different thing — it says nothing about whether
 *   the shell can be embedded BY something else. This closes that
 *   permanently rather than depending on `frame-src` never being relaxed.
 * - `connect-src 'self' http://localhost:* http://*.localhost:* http://127.0.0.1:* http://[::1]:*`,
 *   ONLY when `config.loopbackAvailable` — the port-unreachable watchdog
 *   (`review-shell.tsx`'s `probeReachable`) probes a loopback listener's
 *   ephemeral origin with `fetch(...)` from the shell page, and without this
 *   the browser's own CSP would block that fetch before it ever left the
 *   page, which is a strictly worse failure than the one the probe exists to
 *   detect (a silent, permanent "pending"). `'self'` has to be named
 *   explicitly: once ANY `connect-src` is present, it governs every fetch
 *   from the page, including the shell's own same-origin `/api/v1/*` calls —
 *   omitting `'self'` here would not merely fail to help the probe, it would
 *   break the whole app. Any PORT is allowed (`:*`) because a loopback
 *   listener's port is ephemeral and chosen at open time; the HOST allowlist
 *   is what bounds this, not the port. Absent when loopback is unavailable
 *   (a container without `VIEWER_LOOPBACK_LISTENERS=on`) — there is no
 *   listener to probe, and a `connect-src` this build does not need is a
 *   restriction with no benefit, only a new way to break some future fetch.
 *
 * Skips a request twice over, redundantly on purpose: `req.url` starting
 * with `/p/` covers subdomain mode, where `createSubdomainRewrite` (mounted
 * just above this) has already rewritten the path; `prototypeHostScoped`
 * covers a prototype-host request that has NOT been rewritten, which no
 * mounting in this file can currently produce and is kept as the belt to the
 * rewrite's braces. Either flag is enough reason to skip: the serve
 * router sets its OWN CSP on every `/p/**` response
 * (`resolvePrototypeCsp/resolveIsolatedOriginCsp`, `frame-ancestors 'self'` or
 * the shell's origin), and that must stay the only CSP on a prototype
 * response.
 */
function createShellCspGuard(config: Pick<ViewerConfig, "loopbackAvailable">): RequestHandler {
  const directives = config.loopbackAvailable
    ? [
        "frame-ancestors 'none'",
        // `*.localhost` too (codex round 52): with a fixed port range every
        // deployment's listener is `<deploymentId>.localhost:<port>`, and a
        // CSP host source never matches subdomains on its own, so the
        // review page's reachability probe was blocked before it ever
        // reached the port.
        "connect-src 'self' http://localhost:* http://*.localhost:* http://127.0.0.1:* http://[::1]:*",
      ]
    : ["frame-ancestors 'none'"]
  return function shellCspGuard(req: Request, res: Response, next: NextFunction): void {
    if (req.url.startsWith("/p/")) {
      next()
      return
    }
    if ((req as unknown as PrototypeHostScopedRequest).prototypeHostScoped) {
      next()
      return
    }
    const existing = res.getHeader("Content-Security-Policy")
    // `getHeader` can return `string | string[] | number | undefined` —
    // Node allows a header to be set as an array of values (rare for CSP in
    // this codebase today, but the type is honest about what's possible).
    // Joining with "; " is the same separator `Content-Security-Policy`
    // itself uses between directives, so an array-valued header still
    // appends correctly rather than silently losing the array branch.
    const existingDirectives =
      typeof existing === "string" && existing.length > 0
        ? [existing]
        : Array.isArray(existing) && existing.length > 0
          ? [existing.join("; ")]
          : []
    res.setHeader("Content-Security-Policy", [...existingDirectives, ...directives].join("; "))
    next()
  }
}

export interface AppDeps {
  storage: StorageAdapter
  assets: AssetStore
  config: ViewerConfig
  bridgeScript: string
  /**
   * Bridge bundle version, stamping the external bridge URL served under
   * `/p/{slug}/__desde/bridge-<version>.js` (see `serve-router.ts`).
   * Optional so the many API-route tests that construct `AppDeps` without
   * exercising `/p/**` don't all need updating; `server/index.ts` (the real
   * boot path) always passes the real value from `readBridgeBundle()`.
   */
  bridgeVersion?: string
  /**
   * Optional injection point for the comment SSE fan-out. `createApiRouter`
   * creates its own instance when omitted (normal server boot); tests that
   * need to assert on the bus itself (e.g. that a disconnected SSE client's
   * listener is actually released) construct one and pass it in here.
   */
  changeBus?: CommentChangeBus
  /**
   * The live GitHub clients — auth provider, App client, build queue. See
   * `github-runtime.ts`: the fields are mutable by design, because the App
   * Manifest flow produces credentials mid-process and the routes below must
   * pick them up without a restart.
   *
   * REQUIRED, where the three fields it replaced were each optional. A
   * missing runtime used to be indistinguishable from a configured-but-empty
   * one, and the routes answered both by not registering. Now every route
   * registers unconditionally and reads the runtime at request time, so
   * there has to be a runtime to read — an unconfigured deployment passes one
   * whose three fields are simply undefined. Tests build one with
   * `__tests__/test-github-runtime.ts`.
   */
  github: GithubRuntime
  /**
   * The process's per-deployment loopback listener registry
   * (`serve/loopback-listeners.ts`).
   *
   * REQUIRED, and deliberately so. There must be exactly ONE registry per
   * process: it owns real sockets, and a second one would hand out ports
   * nothing ever reaps and would answer `isPrototypeHost` for listeners the
   * first one does not know about. Making the field required is what forces
   * `server/index.ts` — which already builds the registry — and the test
   * factory to each pass the one they hold, instead of a lazily-constructed
   * default quietly appearing wherever the field was omitted.
   *
   * Nothing opens a listener at boot. `branches/prototype-origin-routes.ts` opens
   * one on first review, and the reaper closes it again once nobody is
   * looking.
   */
  prototypeListeners: LoopbackListenerRegistry
  /**
   * The process's per-deployment server-prototype process manager
   * (`serve/prototype-processes.ts`).
   *
   * REQUIRED for the same reason `prototypeListeners` is: there must be
   * exactly ONE per process. It owns child processes, their ports and their
   * idle timers, so a second instance would start a second child for a
   * deployment the first one already has running, and neither would ever reap
   * the other's. `server/index.ts` builds the one, hands it here AND to every
   * loopback listener's app, and shuts it down on exit. Tests default it to
   * `nullPrototypeProcesses()` through `__tests__/test-app.ts`.
   */
  prototypeProcesses: PrototypeProcesses
  workingVersions: WorkingVersions
  runnerLauncher: RunnerLauncher
  /** Aborted when the server begins to stop, before it stops the prototypes. */
  stopping: AbortSignal
  /**
   * The boot-time local sign-in token, when one was generated. Absent means
   * `GET /auth/local` 404s — which is also what it does, at request time,
   * once `github.authProvider` exists (see `auth/routes.ts`).
   */
  localOperatorToken?: string
  /**
   * THE process's one `EmailProvider`, or absent when SMTP is unconfigured.
   *
   * `server/index.ts` builds it from `config.email` and hands the SAME
   * instance to both this and `startOutboxDrain` — there is deliberately no
   * second construction anywhere, so a deployment cannot end up with two
   * transports (two connection pools, two sets of credentials) for one SMTP
   * server.
   *
   * The routes that send mail gate on THIS field rather than on
   * `config.email`, because it is the field that can actually send. Gating on
   * the config would let a deployment answer "accepted" for a message that had
   * nowhere to go, which is the one failure mode a magic-link route (whose
   * response is deliberately identical for every input — see
   * `auth/routes.ts`) can never surface to anybody.
   */
  /**
   * Mail sender. Reloadable, because SMTP is editable from the settings page
   * and a provider captured at boot could never reflect a later save — see
   * `notify/reloadable-email-provider.ts`. Callers ask `isConfigured()`
   * rather than testing for null, which only means "no provider supplied"
   * (tests).
   */
  email?: ReloadableEmailProvider | null
  buildChangeBus?: BuildChangeBus
  /**
   * The GitHub App Manifest code exchange (`settings/github-setup-routes.ts`). Injected
   * so the setup-route tests never touch the network, exactly as
   * `github.overrides.authProvider` exists so the sign-in tests never do.
   *
   * Omitted in production: the route falls back to a real
   * `POST /app-manifests/{code}/conversions` against GitHub.
   */
  exchangeManifestCode?: (code: string) => Promise<ManifestConversion>
  /**
   * TESTS ONLY: relax the Host allowlist to accept any loopback name on any
   * port. Supertest binds an ephemeral port per app, so the Host it sends is
   * `127.0.0.1:<random>` and no allowlist built from config could contain it.
   *
   * Set exclusively by `server/__tests__/test-app.ts`, which is what every
   * suite imports `createApp` from. The real boot path
   * (`server/index.ts`) never sets it and asserts as much via
   * `assertNoTestHostRelaxation`.
   */
  allowAnyLoopbackPort?: boolean
  /**
   * TESTS ONLY: overrides the prototype-origin SSE stream's heartbeat
   * interval (`branches/prototype-origin-routes.ts`), 25 seconds in production.
   * Lets a test see a `: ping\n\n` without a 25-second wait.
   */
  prototypeOriginStreamPingMs?: number
}

/** Carries the unparsed request body for signature verification. */
export interface RawBodyRequest {
  rawBody?: Buffer
}

export function workingVersionServeDeps(
  deps: AppDeps,
  resolveShellOrigin: (req: Request) => string,
): WorkingVersionServeDeps {
  return {
    config: deps.config,
    storage: deps.storage,
    versions: deps.workingVersions,
    launcher: deps.runnerLauncher,
    bridgeScript: deps.bridgeScript,
    bridgeVersion: deps.bridgeVersion ?? "dev",
    resolveShellOrigin,
  }
}

/**
 * Builds the Express app WITHOUT the Next.js handler, so tests can
 * exercise the API and the serve layer without a Next build. The
 * process entry (server/index.ts) mounts Next after this.
 */
export function createApp(deps: AppDeps): express.Express {
  const app = express()

  // BEFORE anything that reads `req.ip`, which means before the rate limiter
  // and before any handler that logs or keys on an address.
  //
  // Default `false`. Behind a TLS-terminating reverse proxy an operator MUST
  // set VIEWER_TRUST_PROXY, or `req.ip` is the PROXY's address for every
  // request and `rate-limit.ts`'s per-IP buckets collapse into one global
  // bucket that a single abusive visitor can exhaust for everybody. Setting it
  // when there is NO proxy is the opposite failure and worse: the address then
  // comes from a client-supplied header. See `parseTrustProxy` in config.ts,
  // which refuses `true` for exactly that reason.
  app.set("trust proxy", deps.config.trustProxy)

  // Built ONCE, not per request: `resolveShellOriginForRequest` below reuses
  // this SAME object, so the allowlist middleware and the shell-origin
  // resolver can never disagree about what "allowed" means the way two
  // independent constructions eventually would.
  const hostAllowlist = buildHostAllowlist(deps.config, {
    allowAnyLoopbackPort: deps.allowAnyLoopbackPort,
  })

  // The effective serve domain: the configured one, or the local one derived
  // for a `.localhost` public host. Every reader below takes THIS value, so
  // the allowlist predicate, the host scope, the write rule and the rewrite
  // agree on what a prototype host is.
  const serveDomain = effectiveServeDomain(deps.config)

  // FIRST of all, ahead of the subdomain rewrite: no request reaches routing
  // until its `Host` has been matched against a closed set of literal strings
  // built from config. Everything downstream that derives a value from `Host`
  // — the subdomain rewrite here, and shortly the bridge's
  // `data-shell-origin` and the prototype CSP's `frame-ancestors` — is then
  // choosing among a handful of fixed strings rather than echoing a request.
  // See `serve/host-allowlist.ts`.
  app.use(
    createHostAllowlistMiddleware(
      hostAllowlist,
      // Read off the SAME effective serve domain every other reader below
      // uses: the predicate and the enumerated set must agree on what the
      // serve domain is, or subdomain hosts are judged by one and routed by
      // the other.
      serveDomain,
    ),
  )

  /**
   * The serve router's `resolveShellOrigin` for this app — the per-request
   * replacement for the single static `deps.config.publicUrl` this used to
   * pass unconditionally. See `ServeRouterDeps.resolveShellOrigin`'s doc
   * comment for why a fixed value broke a reviewer on the loopback twin
   * spelling (research R2).
   *
   * The output is always one of a closed, config-derived set (never an
   * echoed request Host) — the loopback spellings on the ports
   * `portSuffixesFor` accepts, or `publicUrl` itself (`resolveOrigins`'s own
   * contract). That set is not literally "four fixed strings": a loopback
   * `publicUrl` with no explicit port accepts more than one port suffix (see
   * `host-allowlist.ts`'s `portSuffixesFor`), so more than four combinations
   * can be admitted. What stays true regardless of the count is the shape —
   * the request's `Host` only ever SELECTS among that closed set; it is
   * never emitted verbatim. Contrast this with `app/project/[slug]/page.tsx`'s
   * `internalApiBaseUrl` comment, which explains a case where trusting the
   * request Host for a DIFFERENT purpose (an internal fetch target) would
   * have been a mistake — the two do not generalize to the same rule, and
   * that comment spells out why.
   *
   * `hostIsPrototype` reads `prototypeHostScoped`, which `createPrototypeHostScope`
   * (mounted below) has already set by the time the serve router calls this —
   * both run on the same request object, and the router itself is mounted
   * after both. On a subdomain request that makes the answer `publicUrl`
   * regardless of the slug host's spelling (Task 4b): the reviewer's own
   * shell spelling can never be read off a PROTOTYPE host's `Host` header, so
   * it is not trusted for one.
   */
  function resolveShellOriginForRequest(req: Request): string {
    const host = typeof req.headers.host === "string" ? req.headers.host.toLowerCase() : undefined
    return resolveOrigins({
      requestHost: host,
      hostAllowed: isAllowedHost(hostAllowlist, host, serveDomain),
      hostIsPrototype: Boolean((req as PrototypeHostScopedRequest).prototypeHostScoped),
      publicUrl: deps.config.publicUrl,
      // The CONFIGURED serve domain, not the effective one: `resolveOrigins`
      // takes `localServeDomain` as its own separate input below and derives
      // subdomain mode from the two together, so it must see the raw
      // configured value here to tell "explicitly configured" from "derived".
      serveDomain: deps.config.serveDomain,
      localServeDomain: deps.config.localServeDomain,
      loopbackAvailable: deps.config.loopbackAvailable,
      prototypeOrigin: deps.config.prototypeOrigin,
    }).shellOrigin
  }

  // SECOND, and before the rewrite below: decide whether this request
  // arrived on a PROTOTYPE origin, and if it did, scope it to prototype
  // routes only. See `serve/prototype-host-scope.ts` — this is spec hard
  // requirement 1, and it is what guarantees no session cookie can ever be
  // issued on a prototype origin.
  //
  // The composite is the seam, and on THIS app it holds two members: the
  // `{slug}.{serveDomain}` rule, and the single `VIEWER_PROTOTYPE_ORIGIN`
  // host. Registering the prototype-origin host here is what makes the two
  // fences below mark it and guarantees no session cookie is ever issued on
  // it — the same property subdomain mode gets. A loopback listener's ports
  // never belong here — a listener is a separate `http.Server` with its own
  // app and its own one-host predicate, so a listener's Host never reaches
  // this middleware at all (the allowlist above refuses it first).
  app.use(
    createPrototypeHostScope({
      // Read off the SAME `serveDomain` value as the allowlist and the
      // rewrites below — several readers of one value, for the reason
      // spelled out above.
      registry: composePrototypeHostRegistries(
        createServeDomainRegistry(serveDomain),
        createPrototypeOriginRegistry(deps.config.prototypeOrigin),
      ),
      // A server prototype takes writes; a folder of files does not. The rule
      // only decides whether a write is HEADED for the serve router — the
      // router itself refuses one for anything but a `serve: "server"`
      // deployment on an origin of its own, and a refusal lands on the
      // terminal fence below. `serveDomain` is the same value the rewrite
      // mounted just after this one reads, which is what makes "the rewrite
      // will put this under /p/" true rather than merely likely.
      writeReachesPrototypeRoute: createPrototypeRouteWriteRule(serveDomain),
      // Fixed for the whole app, from config, never from the request (see
      // `createPrototypeHostScope`'s own doc comment on this field). Serves
      // BOTH registries above: subdomain mode inherits `publicUrl`'s scheme
      // by construction (`resolveOrigins`), and so does `prototypeOrigin`
      // (`assertPrototypeOriginConfig` refuses a scheme mismatch at boot).
      originScheme: new URL(deps.config.publicUrl).protocol,
    }),
  )

  // Before the API mount: on a prototype subdomain every path is
  // rewritten into `/p/{slug}/...`, so `acme.{serveDomain}/api/v1/projects`
  // resolves as a prototype ASSET (almost always a 404), not as the API.
  // The API is therefore not merely CSP-blocked on a prototype origin — it
  // is not routed there at all, which is the property that makes subdomain
  // mode a real boundary rather than a policy we emit.
  app.use(createWorkingVersionRoute(workingVersionServeDeps(deps, resolveShellOriginForRequest)))
  app.use(createSubdomainRewrite(serveDomain))

  // Beside the subdomain rewrite: mark a request on the single
  // `VIEWER_PROTOTYPE_ORIGIN` host so the serve router picks the isolated CSP
  // and withholds ACAO for it (`isIsolatedOrigin`), WITHOUT rewriting the path
  // — a request already arrives as `/p/{slug}/...` on this origin (the client
  // builds that URL), and the shared prototype origin is path-namespaced, so
  // the base href / rewrite / prefixed bridge path all still apply. A no-op
  // when `VIEWER_PROTOTYPE_ORIGIN` is unset.
  app.use(createPrototypeOriginMark(deps.config.prototypeOrigin))

  // After the rewrite (so a prototype-host request already starts with
  // `/p/`) and before every shell router below: refuse to let the shell's
  // own responses be framed, and (loopback only) allow the port-watchdog
  // probe's fetch. See `createShellCspGuard`'s doc comment for what this
  // closes and why it is safe on a `/p/**` response.
  app.use(createShellCspGuard(deps.config))

  // Immediately before the API mount: a prototype-host request whose path is
  // not under `/p/` never reaches a shell router. On a subdomain the rewrite
  // above has already made every such path `/p/{slug}/…`, so this is inert
  // here — it is the invariant stated as itself, so it survives a rewrite
  // being changed or dropped. The loopback listener app mounts the same fence
  // for the same reason.
  app.use(createPrototypeHostApiFence())

  const gitHttp = createGitHttp({
    authorize: (req, versionId) => deps.workingVersions.authorizeGit(req, versionId),
    onPushed: (versionId) => deps.workingVersions.onPushed(versionId),
  })
  app.use((req, res, next) => {
    gitHttp(req, res).then((handled) => {
      if (!handled) next()
    }, next)
  })

  // Local subdomain mode spec, decision 6: a request carrying the session
  // cookie name twice on http can only be a tossed `Domain` copy, and
  // clearing it here means the next request from that browser is clean.
  app.use(createSessionCookieHygiene(deps.config))

  app.use(
    "/api/v1",
    // BEFORE the JSON parser: a refused request should cost the process a
    // map lookup, not a 1 MB body parse. The limiter selects its own lanes —
    // resolve / participant-invite / comment writes / auth (which now also
    // covers the admin invite + sign-in-link routes, M1) — and every lane
    // OTHER than `auth` requires a non-GET method, so neither the comment
    // SSE stream nor the build-log stream can ever be swept into it. `auth`
    // itself DOES match a GET on purpose (the OAuth callback and every
    // sign-in-link redemption are top-level navigations), which is why "by
    // construction never matches a GET" was the wrong claim to make here —
    // see `rate-limit.ts`'s own doc comment for the invariant this actually
    // relies on.
    createApiRateLimit(),
    express.json({
      limit: "1mb",
      type: ["application/json", "application/*+json"],
      // Stash the EXACT bytes for the GitHub webhook's HMAC. The signature
      // covers what GitHub sent; re-serializing the parsed object produces
      // different bytes (key order, whitespace, unicode escaping) and would
      // never match. A `raw()` parser on the webhook route itself cannot
      // work either — this parser runs first and has already consumed the
      // stream, so the route would see a parsed object and 401 every
      // delivery. `verify` is the one hook that sees the buffer before
      // parsing.
      verify: (req, _res, buf) => {
        ;(req as RawBodyRequest).rawBody = Buffer.from(buf)
      },
    }),
    createApiRouter(deps),
  )
  app.use(
    createServeRouter({
      storage: deps.storage,
      assets: deps.assets,
      config: deps.config,
      resolveShellOrigin: resolveShellOriginForRequest,
      bridgeScript: deps.bridgeScript,
      bridgeVersion: deps.bridgeVersion ?? "dev",
      prototypeCsp: deps.config.prototypeCsp,
      prototypeProcesses: deps.prototypeProcesses,
    }),
  )
  app.use(createRootAssetFallback({ storage: deps.storage, assets: deps.assets, config: deps.config }))

  // LAST, because the Next.js catch-all handler is mounted OUTSIDE this
  // function (`server/index.ts` mounts it after `createApp` returns) and a
  // prototype-host request must not reach a shell page — the sign-in page
  // above all — on an origin that must never have one.
  //
  // A different rule from the fence above, not a repeat of it. That one is a
  // path prefix; this one is positional: everything above this line is the
  // prototype's own content, so a marked request that got this far has not
  // been answered with prototype content and there is nothing correct left to
  // do with it. That closes what a prefix rule structurally cannot — `GET /p/`
  // exactly passes the prefix test, matches no serve route, and would
  // otherwise be answered by Next.
  app.use(createPrototypeHostTerminalFence())

  // Shared with each per-deployment loopback listener's app, which needs the
  // same "never fall through to Express's stack-trace default" guarantee.
  // See `error-handler.ts`.
  app.use(createErrorHandler())

  return app
}
