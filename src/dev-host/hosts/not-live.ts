import type { FrameworkDetectionResult } from "../framework-detection.js"
import type { HostFailure } from "./types.js"

type NotSupported = Extract<FrameworkDetectionResult, { ok: false }>["reason"]

const PROJECT: Record<NotSupported, string> = {
  "no-package-json": "There is no package.json at the top of the repo. The app has to be there.",
  "malformed-package-json": "The package.json at the top of the repo can't be read.",
  "missing-framework":
    "The package.json at the top of the repo has neither React nor Vue. The app has to be at the top of the repo and use one of them.",
  "wrong-vue-major": "It uses an older version of Vue. Only Vue 3 can run live.",
}

const NOT_ONE_OF_OURS = "It doesn't use Vite, Next.js, Nuxt or React Router."

/**
 * Why a project can't run as a working version, for the people who open it.
 * The Editor's own messages name its flags and folders on the server, so they
 * can't be shown there.
 */
export function whyNotLive(cause: NotSupported | HostFailure["code"]): string {
  if (cause in PROJECT) return PROJECT[cause as NotSupported]
  if (cause === "ambiguous-host") return "It is set up for more than one kind of dev server, so the Viewer can't tell which one to start."
  return NOT_ONE_OF_OURS
}
