import test from "node:test"
import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { JenkinsClient } from "../src/jenkins-client.js"

const withServer = async (
  answer: (res: ServerResponse) => void,
  run: (url: string) => Promise<void>,
) => {
  const server = createServer((_req, res) => answer(res))
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

const stall = (res: ServerResponse) => {
  res.writeHead(200, { "content-type": "text/plain", "x-text-size": "7" })
  res.write("partial")
}

test("a body that stalls after its headers times out", { timeout: 5000 }, () =>
  withServer(stall, async (url) => {
    const client = new JenkinsClient(url, "", "", { timeout: 200 })
    await assert.rejects(client.getConsoleText("api-gateway", 1), {
      status: 0,
      message: /no data received for 200 ms/,
    })
    await assert.rejects(client.downloadArtifact("api-gateway", 1, "a.zip"))
    await assert.rejects(client.streamConsole("api-gateway", 1, () => {}, 10))
  }),
)

test(
  "a slow body that keeps arriving outlives the timeout",
  { timeout: 5000 },
  () =>
    withServer(
      (res) => {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" })
        // "é" is split across two chunks: decoding must wait for the whole body.
        const bytes = Buffer.from("café ".repeat(8))
        let at = 0
        const id = setInterval(() => {
          res.write(bytes.subarray(at, (at += 4)))
          if (at >= bytes.length) {
            clearInterval(id)
            res.end()
          }
        }, 50)
      },
      async (url) => {
        const client = new JenkinsClient(url, "", "", { timeout: 200 })
        assert.equal(
          await client.getConsoleText("api-gateway", 1),
          "café ".repeat(8),
        )
      },
    ),
)
