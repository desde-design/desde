import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, it } from "vitest"
import { RUNNER_SECRET_HEADER } from "../../server/serve/ws-tunnel"
import { startRunnerFront } from "../front"

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

// A dev server closes a connection nobody used for a few seconds. A request
// that goes out just then must not become an error page.
it("answers when the dev server closes a connection it was done with", async () => {
  const dev = createServer((_req, res) => void res.end("page"))
  dev.on("connection", (socket) => {
    let requests = 0
    socket.prependListener("data", () => {
      requests += 1
      if (requests > 1) socket.destroy()
    })
  })
  servers.push(dev)
  await new Promise<void>((done) => dev.listen(0, "127.0.0.1", done))
  const { port } = dev.address() as AddressInfo
  const front = await startRunnerFront({ secret: "s", port: 0, devServer: () => ({ host: "127.0.0.1", port }), control: async () => {} })
  servers.push(front)

  const statuses: number[] = []
  for (let i = 0; i < 3; i++) {
    const answer = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}/`, { headers: { [RUNNER_SECRET_HEADER]: "s" } })
    await answer.text()
    statuses.push(answer.status)
  }
  expect(statuses).toEqual([200, 200, 200])
})
