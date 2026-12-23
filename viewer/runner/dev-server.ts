/**
 * The user's own dev server, in a process of its own.
 *
 * The runner starts and stops it. It never gets the runner's key, and it is
 * replaced as a whole when packages change, because a running dev server keeps
 * old packages in memory.
 */
import { startPrototype } from "../../src/dev-host/start"

export type DevServerMessage = { ready: true; host: string; port: number } | { ready: false; detail: string }

async function main(): Promise<void> {
  const [root = "", port = "", artifactDir = ""] = process.argv.slice(2)
  const send = (message: DevServerMessage): Promise<void> =>
    new Promise((resolve) => (process.send ? process.send(message, () => resolve()) : resolve()))
  // The runner is gone: stop too, instead of holding memory for nobody.
  process.on("disconnect", () => process.exit(0))
  const started = await startPrototype({ root, port: Number(port), artifactDir })
  if (!started.ok) {
    await send({ ready: false, detail: started.detail })
    process.exit(3)
  }
  const url = new URL(started.url)
  await send({ ready: true, host: url.hostname, port: Number(url.port) })
}

main().catch((error: unknown) => {
  console.error(error)
  process.exit(1)
})
