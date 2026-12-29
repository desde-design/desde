import express from "express"
import { createServer } from "node:net"
import request from "supertest"
import { expect, it } from "vitest"

it("keeps its port for itself, so another process can't answer in its place", async () => {
  // desde-allow-own-server: this test is about the server that request() opens
  const app = express().get("/", (req, res) => void res.send(req.headers.host))
  const port = Number((await request(app).get("/")).text.split(":")[1])
  const other = createServer((socket) => socket.resetAndDestroy())
  const bound = await new Promise((done) => {
    other.once("error", (error: NodeJS.ErrnoException) => done(error.code))
    other.listen(port, "127.0.0.1", () => done("taken over"))
  })
  other.close()
  expect(bound).toBe("EADDRINUSE")
})
