const GB = 1024 * 1024 * 1024
/** A short address on purpose: the review frame blocks links that open a new tab, so people copy it. */
const HELP = "desde.design/docs/viewer/deploy/memory"

/** What the Viewer knew when it had no memory for another prototype. */
export interface MemoryWait {
  /** Bytes the running prototypes use. */
  used: number
  /** Bytes they may use together. */
  budget: number
  /** A prototype used within this time is not stopped for another. */
  inUseMs: number
}

const gigabytes = (bytes: number): string => `${Number((bytes / GB).toFixed(1))} GB`
const minutes = (ms: number): string => {
  const n = Math.max(1, Math.round(ms / 60_000))
  return n === 1 ? "minute" : `${n} minutes`
}

export function memoryUse(wait: MemoryWait): string {
  return `running ones use ${gigabytes(wait.used)} of the ${gigabytes(wait.budget)} they may use`
}

/** Shown in the prototype's place. It asks again on its own. It never names another prototype. */
export function memoryWaitPage(wait: MemoryWait, refreshSeconds: number): string {
  const time = minutes(wait.inUseMs)
  const goes = time === "minute" ? "a minute" : time
  return [
    `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="${refreshSeconds}"><title>Waiting for memory</title>`,
    `<h1>Waiting for memory</h1>`,
    `<p>This prototype will start on its own. You can leave this page open.</p>`,
    `<p>The Viewer has no memory left for another prototype: ${memoryUse(wait)}. All of them were used in the last ${time}. When one goes ${goes} without use, it is paused and this one starts.</p>`,
    `<h2>Seeing this often?</h2>`,
    `<p>This Viewer may need more memory. Send this page to an Admin. How to add memory: ${HELP}</p>`,
  ].join("")
}
