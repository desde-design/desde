import { Server } from "node:http"
import next from "next"
import { fileURLToPath } from "node:url"
import { join, resolve } from "node:path"
import { DiskAssetStore } from "./shared/assets/disk-asset-store"
import { seedDomainRulesFromEnv } from "./auth/gate"
import { createLocalOperatorToken, ensureLocalOperatorUser, shouldMintLocalOperatorToken } from "./auth/local-operator"
import { startSessionSweep } from "./auth/session-sweep"
import { loadConfig } from "./config"
import { decideBrowserOpen, openUrl } from "./open-browser"
import { loadRuntimeConfig, updateRuntimeConfig } from "./runtime-config"
import { createApp, workingVersionServeDeps, type AppDeps } from "./create-app"
import { parseMemoryBudget } from "./serve/process-memory"
import { createGitStore } from "./drafts/git-store"
import { startPackageCleanup } from "./drafts/package-cleanup"
import { createLocalRunnerLauncher } from "./drafts/runner-launcher"
import { attachWorkingVersionUpgrades, createLocalWorkingVersion, upgradeWorkingVersion } from "./drafts/serve"
import { createWorkingVersions } from "./drafts/service"
import { isVersionId } from "./drafts/version-id"
import { DEMO_SLUG, seedDemoProject } from "./projects/demo/seed-demo-project"
import { resolveOrigins } from "./serve/prototype-origin-resolve"
import { createReloadableEmailProvider } from "./shared/notify/reloadable-email-provider"
import { emailStatusLine } from "./shared/notify/email-status-line"
import { startOutboxDrain } from "./shared/notify/outbox-drain"
import { readBridgeBundle } from "./serve/html-inject"
import { assertNoTestHostRelaxation } from "./serve/host-allowlist"
import { createLoopbackListenerApp } from "./serve/loopback-listener-app"
import { createLoopbackListenerRegistry } from "./serve/loopback-listeners"
import { createPrototypeProcesses } from "./serve/prototype-processes"
import { bootBannerLines } from "./boot-banner"
import { originModeBannerLines } from "./serve/origin-mode-banner"
import { assertOriginConfig, assertPrototypeOriginConfig } from "./serve/prototype-origin-resolve"
import { SqliteStorage } from "./shared/storage/sqlite-storage"
import { createBuildChangeBus } from "./builds/build-change-bus"
import { reconcileActivations, reconcileCheckouts } from "./builds/checkouts"
import { createGithubRuntime } from "./github-runtime"
import type { StorageAdapter } from "./shared/storage/types"
import type { AssetStore } from "./shared/assets/types"

const viewerRoot = fileURLToPath(new URL("..", import.meta.url))

async function main(): Promise<void> {
  const config = loadConfig()
  // Refuses a config that would put a prototype on the shell's own host,
  // before this process opens a port. See `prototype-origin-resolve.ts`
  // for what it checks and why.
  assertOriginConfig(config)
  // Refuses a VIEWER_PROTOTYPE_ORIGIN that is the shell's own origin, a
  // different scheme, or same-site with the shell — see
  // `prototype-origin-resolve.ts` for why each is unsafe. No-op when unset.
  assertPrototypeOriginConfig(config)
  const dev = process.env.NODE_ENV !== "production"

  // SQLite + disk are the only implementations. The StorageAdapter and
  // AssetStore SEAMS remain — they are what let the suites run against an
  // in-memory impl, and what a future backend would plug into — but there
  // is deliberately no second production impl to keep in sync.
  const storage: StorageAdapter = new SqliteStorage(join(config.dataDir, "viewer.db"))
  const assets: AssetStore = new DiskAssetStore(join(config.dataDir, "assets"))
  const { script: bridgeScript, version: bridgeVersion } = readBridgeBundle()

  // Fix wave 9, item 2: reconcile any deployment a crash or `SIGKILL` left
  // stuck at `"building"`. The graceful-shutdown path (`buildQueue.shutdown()`
  // below) only runs on SIGINT/SIGTERM — a harder kill skips it entirely,
  // and nothing else ever moves a `"building"` row out of that status. Run
  // BEFORE the app serves, so no request can observe a stale `"building"`
  // deployment this boot is about to correct.
  const interrupted = await storage.markInterruptedBuildsFailed()
  if (interrupted > 0) {
    console.log(
      `[viewer] marked ${interrupted} build${interrupted === 1 ? "" : "s"} left "building" by a previous crash/restart as failed`,
    )
  }
  // The same for a build the crash interrupted one write later, between
  // marking it deployed and activating it (codex round 56): its assets
  // would otherwise be left alone by every sweep for ever.
  const abandoned = await reconcileActivations(storage)
  if (abandoned > 0) {
    console.log(`[viewer] marked ${abandoned} build${abandoned === 1 ? "" : "s"} left deployed but never activated as failed`)
  }

  // One-way conversion of `VIEWER_ALLOWED_EMAIL_DOMAINS` into stored domain
  // rules, on the first boot after the upgrade. Awaited before anything is
  // served, so no sign-in can race a half-written rule set.
  //
  // Never fatal, and the failure direction is why. A missing domain rule
  // admits NOBODY, so a viewer that boots without its rules is closed, not
  // open — whereas a viewer that refuses to boot over a rule write is simply
  // down. An admin can add the rule in the product either way. See
  // `seedDomainRulesFromEnv` for the partial-failure caveat.
  try {
    await seedDomainRulesFromEnv(storage, config)
  } catch (error) {
    console.error(
      "[viewer] failed to convert VIEWER_ALLOWED_EMAIL_DOMAINS into domain rules. " +
        "Add them from Settings › Domain rules instead:",
      error,
    )
  }

  // The auth provider, the App client and the build queue, in one holder
  // that can be refilled without restarting the process — see
  // `github-runtime.ts`. Builds require the GitHub App (the runner clones
  // with an installation token), so an unconfigured deployment simply has no
  // queue and the trigger route 503s rather than the process failing to boot.
  // THE process's one server-prototype process manager. A `serve: "server"`
  // deployment runs out of the checkout its build kept, which is why this is
  // built from the same `checkouts` root the build queue and the build runner
  // use. Nothing starts at boot: the serve router starts a child on the first
  // request that needs one, and the reaper below stops it once idle.
  const liveRoot = resolve(config.dataDir, "live")
  const prototypeProcesses = createPrototypeProcesses({
    checkoutsRoot: join(config.dataDir, "checkouts"),
    extraRoots: [liveRoot],
    memoryBudget: parseMemoryBudget(process.env.VIEWER_PROTOTYPE_MEMORY_MB),
  })
  // A previous Viewer that died without its graceful shutdown (SIGKILL, an
  // uncaught exception) left its detached children running, and this
  // manager cannot see them (codex round 33). Reaped first, so no child is
  // running out of a checkout the reconcile below removes.
  const orphans = await prototypeProcesses.reapOrphans()
  if (orphans > 0) {
    console.log(`[viewer] stopped ${orphans} prototype server${orphans === 1 ? "" : "s"} left running by a previous Viewer`)
  }
  // A checkout moved into place by a build the crash interrupted before its
  // row went live is nobody's rollback target and nothing else revisits it.
  const stray = await reconcileCheckouts(storage, join(config.dataDir, "checkouts"))
  if (stray > 0) {
    console.log(`[viewer] removed ${stray} checkout${stray === 1 ? "" : "s"} left by builds that never went live`)
  }

  const buildChangeBus = createBuildChangeBus()
  // Per-deployment loopback listeners: each one an `http.Server` on an
  // ephemeral loopback port serving ONE deployment at `/`, so a prototype
  // gets an origin of its own on a laptop without DNS. Nothing opens one at
  // boot — the prototype-origin API opens one on first review and the reaper
  // below closes it again once nobody is looking. See
  // `serve/loopback-listeners.ts`.
  // Read when a page is asked for, by which time `appDeps` exists.
  const serveDeps = (resolveShellOrigin: () => string) => workingVersionServeDeps(appDeps, resolveShellOrigin)
  const prototypeListeners = createLoopbackListenerRegistry({
    onUpgrade: (id, req, socket, head) => {
      if (!isVersionId(id)) return void socket.destroy()
      upgradeWorkingVersion(serveDeps(() => ""), id, req, socket, head, { local: true }).catch(() => socket.destroy())
    },
    makeApp: (context) =>
      createLoopbackListenerApp({
        ...context,
        ...(isVersionId(context.deploymentId)
          ? { serveVersion: createLocalWorkingVersion(serveDeps(() => context.shellOrigin), context.deploymentId) }
          : {}),
        storage,
        assets,
        config,
        bridgeScript,
        bridgeVersion,
        prototypeCsp: config.prototypeCsp,
        // The SAME manager the shell app gets — one child per deployment, not
        // one per origin it is reviewed on.
        prototypeProcesses,
      }),
    portRange: config.loopbackPortRange,
    bindAllInterfaces: config.loopbackBindAllInterfaces,
  })

  // ONE provider for the whole process, built BEFORE the GitHub runtime and
  // the app because every consumer takes the same instance: the build queue,
  // which asks whether email is on when a build fails, the API routes that
  // send invite and sign-in mail (`AppDeps.email`), and the outbox drain. A
  // second `createSmtpEmailProvider` call would open a second nodemailer
  // transport — a second connection pool against one SMTP server — for no
  // reason at all.
  // Always present, sometimes unconfigured. It answers `isConfigured()`
  // rather than being null, because SMTP can now be set from the settings
  // page while the process runs — a null captured here would stay null for
  // the life of the process. See `reloadable-email-provider.ts`.
  const email = createReloadableEmailProvider(config.email)

  const github = createGithubRuntime({
    config,
    storage,
    assets,
    // Every log flush and every status transition emits here, which is what
    // makes the SSE stream live rather than polled.
    onBuildChange: (deploymentId) => buildChangeBus.emit(deploymentId),
    // Tells open review pages that the latest deployment failed, or no longer has.
    onBuilds: (projectId) => buildChangeBus.emitBuilds(projectId),
    emailConfigured: () => email.isConfigured(),
    // A superseded deployment's checkout is deleted after a successful build.
    // `retire`, not `stop`: stop alone would leave the entry `stopped`,
    // which `ensure` treats as safe to start again — a request landing in
    // the gap between this hook and the actual delete could then spawn a
    // fresh child into a directory that is mid-delete. `retire` stops the
    // process AND leaves it permanently refusing, closing that window.
    // The listener pinned to that deployment closes first (codex round 32):
    // a request landing after this hook is refused by the registry rather
    // than proxied into a directory that is mid-delete.
    beforeCheckoutRemove: async (deploymentId) => {
      await prototypeListeners.closeForDeployment(deploymentId)
      await prototypeProcesses.retire(deploymentId)
    },
    // Once the directory `retire` was guarding is actually gone, drop the
    // permanent map entry it left behind — otherwise every id ever pruned
    // keeps occupying a live entry forever, and every later build re-visits
    // it for nothing (codex round 3, item 4).
    afterCheckoutRemove: (deploymentId) => prototypeProcesses.forget(deploymentId),
    // A superseded deployment of EITHER kind loses its assets; the loopback
    // listener pinned to it used to outlive them until the idle reap, and in
    // a container that is one of the fixed range's twenty ports held for up
    // to thirty minutes per superseded deployment (codex round 32).
    beforeAssetsRemove: (deploymentId) => prototypeListeners.closeForDeployment(deploymentId),
  })

  const runnerLauncher = createLocalRunnerLauncher({
    processes: prototypeProcesses,
    root: liveRoot,
    serverUrl: `http://127.0.0.1:${config.port}`,
  })
  const workingVersions = createWorkingVersions({
    storage,
    store: createGitStore(resolve(config.dataDir, "git")),
    launcher: runnerLauncher,
    github,
  })

  // No GitHub sign-in configured means nobody could otherwise obtain a
  // session, and without a session every write from the dashboard 401s.
  // See `auth/local-operator.ts` for why a printed token is the right trade
  // here and not a security hole, and `shouldMintLocalOperatorToken` for why
  // the allowlist is the second half of the condition.
  const localOperatorToken = shouldMintLocalOperatorToken(config)
    ? createLocalOperatorToken()
    : undefined

  if (config.seedDemoProject) {
    // Never fatal. A demo that fails to seed is a cosmetic loss; a viewer
    // that refuses to boot over one is not.
    try {
      // In local mode the operator is a known user BEFORE they ever sign in —
      // `ensureLocalOperatorUser` is the same upsert the sign-in route
      // performs, keyed on the same identity — so the demo's access list names
      // a real account from the first boot rather than being empty.
      const demoMember = localOperatorToken !== undefined ? await ensureLocalOperatorUser(storage) : null
      // Which path the demo's own pages will live at, so its seeded comments
      // carry a page key that matches. `resolveOrigins` is normally a
      // per-request call, but it documents a boot-shaped branch: with no
      // request host, and the host neither allowed nor a prototype host, the
      // mode is decided from `publicUrl` alone. That is exactly the question
      // here, so this reuses the real precedence rather than restating it.
      //
      // Prototypes that get an origin of their own are served at that
      // origin's ROOT; the other two modes namespace them under `/p/{slug}/`.
      const demoOrigins = resolveOrigins({
        requestHost: undefined,
        hostAllowed: false,
        hostIsPrototype: false,
        publicUrl: config.publicUrl,
        serveDomain: config.serveDomain,
        localServeDomain: config.localServeDomain,
        loopbackAvailable: config.loopbackAvailable,
        prototypeOrigin: config.prototypeOrigin,
      })
      const demoPagePrefix =
        demoOrigins.mode === "subdomain" || demoOrigins.mode === "loopback"
          ? "/"
          : `/p/${DEMO_SLUG}/`

      const outcome = await seedDemoProject({
        storage,
        assets,
        dataDir: config.dataDir,
        fixtureDir: join(viewerRoot, "fixtures", "demo-react", "dist"),
        commentPagePrefix: demoPagePrefix,
        ...(demoMember ? { seedMemberUserId: demoMember.id } : {}),
      })
      if (outcome === "seeded") {
        console.log(`[viewer] seeded the demo project → ${config.publicUrl}/p/${DEMO_SLUG}/`)
      }
    } catch (error) {
      console.error("[viewer] failed to seed the demo project:", error)
    }
  }

  const stopping = new AbortController()
  const appDeps: AppDeps = {
    storage,
    assets,
    config,
    bridgeScript,
    bridgeVersion,
    github,
    // The process's ONE listener registry, built above. `AppDeps` requires it
    // so this wiring cannot be forgotten — see its doc comment.
    prototypeListeners,
    prototypeProcesses,
    workingVersions,
    runnerLauncher,
    stopping: stopping.signal,
    buildChangeBus,
    localOperatorToken,
    email,
  }
  // The Host allowlist's test-only relaxation must never reach a real boot.
  // Asserted rather than merely left unset, so that an edit which one day
  // threads a config value into these deps fails here instead of silently
  // widening the allowlist to every loopback name on every port.
  assertNoTestHostRelaxation(appDeps)
  const app = createApp(appDeps)

  const stopOutboxDrain = startOutboxDrain({ storage, email, config })
  // Runs regardless of whether `config.githubAuth` is configured — sessions
  // are a capability of the viewer itself now, not of GitHub sign-in, and
  // the sweep itself is agnostic to how a session started (see
  // session-sweep.ts). Sweeps once at boot, then every 6h.
  const stopSessionSweep = startSessionSweep({ storage })

  // Its own timer rather than a second job on the session sweep's tick: that
  // one runs every 6 hours, which cannot implement a 30-minute idle bound.
  // The timer is unref'd, so it never keeps the process alive on its own.
  const stopListenerReaper = prototypeListeners.startReaper()

  // The same idea one layer down: a server prototype's child process is
  // stopped once nobody has asked for it in 30 minutes. Also unref'd.
  const stopProcessReaper = prototypeProcesses.startReaper()

  // Next 16's default dev bundler (Turbopack) refuses to start when
  // node_modules resolves through a symlink that points outside its
  // detected project root (e.g. a git worktree sharing another checkout's
  // node_modules): "Symlink [project]/node_modules is invalid, it points
  // out of the filesystem root". A normal `git clone && npm install` never
  // produces that layout, so Turbopack stays the default — VIEWER_DEV_BUNDLER
  // (see server/config.ts) is the escape hatch: set it to "webpack" if you
  // hit that crash (symlinked node_modules is the tell) to force the stable
  // webpack dev bundler instead. Bundler choice only, not a behavior change,
  // and only meaningful in dev — production serves the prebuilt `.next`.
  // Never listens. Next gets its socket upgrades through it, so it only sees
  // the ones `attachWorkingVersionUpgrades` passes on.
  const shellUpgrades = new Server()
  const nextApp = next({
    dev,
    dir: viewerRoot,
    httpServer: shellUpgrades,
    ...(dev && config.devBundler === "webpack" ? { webpack: true } : {}),
  })
  await nextApp.prepare()
  const handle = nextApp.getRequestHandler()
  // Mounted last: the API and /p/* routers claim their paths first.
  app.use((req, res) => {
    void handle(req, res)
  })

  const stopCleanup = startPackageCleanup(runnerLauncher)
  const server = app.listen(config.port, () => {
    const signInUrl = localOperatorToken
      ? `${config.publicUrl}/api/v1/auth/local?token=${localOperatorToken}`
      : null
    // Which origin mode a prototype gets served from, decided from config
    // alone (no request has happened yet). See `origin-mode-banner.ts` for
    // the exact wording of each mode.
    //
    // Every line goes out on stdout, warnings included. `boot-banner.ts`
    // explains why: stdout and stderr are separate pipes, so splitting the
    // banner across them let the reader reorder it, and under Docker that
    // pushed the sign-in URL above four warnings instead of below them.
    const banner = bootBannerLines({
      profile: config.profile,
      bridgeVersion,
      publicUrl: config.publicUrl,
      originLines: originModeBannerLines(config).lines,
      emailStatus: emailStatusLine(email),
      adminTokenSet: Boolean(config.adminToken),
      signInUrl,
    })
    for (const line of banner) console.log(line)

    // Open a tab, the way the Editor CLI already does on boot. The URL is
    // still printed above either way: this is a convenience, and every
    // reason it declines leaves the reader exactly where they were.
    const browser = decideBrowserOpen({
      dashboardUrl: config.publicUrl,
      signInUrl,
      lastOpenedForPpid: loadRuntimeConfig(config.dataDir).browserOpenedForPpid,
      currentPpid: process.ppid,
      isInteractive: process.stdout.isTTY === true,
      envValue: process.env.VIEWER_OPEN_BROWSER,
    })
    if (browser.open) {
      // Recorded BEFORE the spawn, and not conditional on it succeeding. The
      // record answers "has this run already tried", so a machine with no
      // opener must not retry on every watch restart for the rest of the run.
      updateRuntimeConfig(config.dataDir, { browserOpenedForPpid: browser.ppid })
      openUrl(browser.url)
    }
    // The "nobody can sign in" warning that used to live here is gone with
    // `shouldMintLocalOperatorToken`'s second conjunct (viewer-membership
    // Task 4): with no GitHub sign-in configured a token is now ALWAYS minted,
    // so the state it warned about — no provider and no printed token — can no
    // longer occur.
  })

  attachWorkingVersionUpgrades(server, shellUpgrades, workingVersionServeDeps(appDeps, () => ""))

  const shutdown = async (): Promise<void> => {
    // Before the prototypes stop, or open pages would take that for a pause.
    stopping.abort()
    stopOutboxDrain()
    stopSessionSweep()
    stopListenerReaper()
    stopProcessReaper()
    stopCleanup()
    // BEFORE the listeners close: a listener answering a request that is
    // mid-proxy still needs the child on the other end, and a child is a
    // detached process group that nothing else will ever reap — leaving one
    // behind would hold its port against the next boot. `shutdown()` SIGTERMs
    // each one and escalates to SIGKILL after 5s, so this cannot stall.
    await prototypeProcesses.shutdown()
    // Before the main server: each prototype listener is a separate
    // `http.Server` holding its own port, and nothing else will ever close
    // them. `closeAll` destroys open connections rather than waiting on
    // keep-alive, so this cannot stall the shutdown.
    await prototypeListeners.closeAll()
    // Before closing storage: an in-flight build must be marked `failed`,
    // or it stays `building` forever — a spinner in the UI that can never
    // resolve, since the in-memory lock guarding it died with the process.
    const buildQueue = github.buildQueue
    if (buildQueue) await buildQueue.shutdown()
    server.close()
    await storage.close()
    process.exit(0)
  }
  process.on("SIGINT", () => void shutdown())
  process.on("SIGTERM", () => void shutdown())
}

main().catch((error: unknown) => {
  console.error("[viewer] failed to start:", error)
  process.exit(1)
})
