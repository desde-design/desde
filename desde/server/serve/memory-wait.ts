import type { PrototypePage } from "./prototype-page"

const GB = 1024 * 1024 * 1024

/** What the server knew when it had no memory for another prototype. */
export interface MemoryWait {
  /** Bytes the running prototypes use. */
  used: number
  /** Bytes they may use together. */
  budget: number
  /** A prototype used within this time is not stopped for another, unless its page was closed. */
  inUseMs: number
}

const gigabytes = (bytes: number): string => `${Number((bytes / GB).toFixed(1))} GB`
export const duration = (ms: number): string => {
  const [n, unit] = ms < 60_000 ? [Math.round(ms / 1000), "second"] : [Math.round(ms / 60_000), "minute"]
  return `${n} ${unit}${n === 1 ? "" : "s"}`
}

export function memoryUse(wait: MemoryWait): string {
  return `running ones use ${gigabytes(wait.used)} of the ${gigabytes(wait.budget)} they may use`
}

/** Shown in the prototype's place. It never names another prototype. */
export function memoryWaitPage(wait: MemoryWait, retrySeconds: number): PrototypePage {
  return {
    title: "Waiting for memory",
    text: `Other projects are using all the memory. Close one you don't need, or wait until one has been idle for ${duration(wait.inUseMs)}. Then this one starts by itself.`,
    retry: { seconds: retrySeconds, countdown: true },
  }
}
