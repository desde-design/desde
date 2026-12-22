import { mkdir, realpath } from "node:fs/promises"
import { detectFramework } from "./framework-detection.js"
import { DEFAULT_ENABLED } from "./hosts/enabled-hosts.js"
import { whyNotLive } from "./hosts/not-live.js"
import { resolveHost } from "./hosts/resolve.js"
import { runHost } from "./hosts/run.js"
import type { HostId } from "./hosts/types.js"
import { jsxSourceTagPlugin } from "./plugins/jsx-source-tag-plugin.js"
import { sourceTagPlugin } from "./plugins/source-tag-plugin.js"
import { tracerPlugins } from "./plugins/tracer-plugin.js"

export type StartResult =
  /** Use `url`, not the port you asked for. Only plain Vite listens there; the other hosts pick a free port. */
  | { ok: true; hostId: HostId; url: string; close: () => Promise<void> }
  /** This kind of project has no live version yet. `detail` says why, for the people who open it. */
  | { ok: false; detail: string }

/**
 * Starts a project's own dev server with source marks and nothing else: no
 * bridge, no editing. The caller puts its own proxy in front.
 */
export async function startPrototype(opts: { root: string; port: number; artifactDir: string }): Promise<StartResult> {
  const root = await realpath(opts.root)
  const detection = await detectFramework(root)
  if (!detection.ok) return { ok: false, detail: whyNotLive(detection.reason) }
  const resolution = resolveHost(detection)
  if (!resolution.ok) return { ok: false, detail: whyNotLive(resolution.failure.code) }
  for (const warning of detection.warnings) console.warn(warning)
  // The "hosts" setting in desde.config.json is for the Editor, where "off" means
  // "I start my own server". There is no such server here, so it is not read.
  if (!DEFAULT_ENABLED.includes(resolution.hostId)) return { ok: false, detail: whyNotLive("no-in-process-host") }

  await mkdir(opts.artifactDir, { recursive: true })
  // Dev servers and their config files expect to run in the project's folder.
  process.chdir(root)
  const run = await runHost({
    hostId: resolution.hostId,
    repoRoot: root,
    prototypeRoot: root,
    framework: detection.framework,
    languages: detection.languages,
    frontDoor: { host: "127.0.0.1", port: opts.port },
    bridge: null,
    artifactDir: opts.artifactDir,
    plugins: (policy) =>
      detection.framework === "react"
        ? [jsxSourceTagPlugin({ policy })]
        : [sourceTagPlugin({ policy }), ...tracerPlugins({ repoRoot: root, viteRoot: root })],
  })
  return { ok: true, hostId: resolution.hostId, url: run.url, close: () => run.close() }
}
