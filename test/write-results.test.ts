import test from "node:test"
import assert from "node:assert/strict"
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http"
import type { AddressInfo } from "node:net"
import { JenkinsClient } from "../src/jenkins-client.js"

type Answer = (req: IncomingMessage, res: ServerResponse) => void

const withJenkins = async (
  answer: Answer,
  run: (client: JenkinsClient, requests: string[]) => Promise<void>,
  opts: { timeout?: number; retries?: number } = {},
) => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.url === "/login") {
      res.writeHead(200, { "content-type": "text/html" })
      return res.end("<!DOCTYPE html>Sign in")
    }
    if (req.url?.startsWith("/crumbIssuer")) return res.writeHead(404).end()
    answer(req, res)
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    await run(
      new JenkinsClient(url, "u", "t", { retryDelay: 1, ...opts }),
      requests,
    )
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

const redirectTo =
  (location: string | ((req: IncomingMessage) => string)): Answer =>
  (req, res) =>
    res
      .writeHead(302, {
        location: typeof location === "string" ? location : location(req),
      })
      .end()

for (const [name, target, message] of [
  ["a login page", "/login", /Nothing was done/],
  // What a proxy does to send http:// to https://: the POST went nowhere.
  [
    "the same path under another scheme",
    (req: IncomingMessage) => `https://${req.headers.host}${req.url}`,
    /Nothing was done/,
  ],
  ["another host", "http://localhost:1/sso", /did not confirm/],
] as const)
  test(`a write redirected to ${name} fails instead of claiming success`, () =>
    withJenkins(redirectTo(target), async (client) => {
      const refused = { message }
      await assert.rejects(client.triggerBuild("api-gateway"), refused)
      await assert.rejects(
        client.triggerBuildWithParameters("api-gateway", { A: "1" }),
        refused,
      )
      await assert.rejects(client.stopBuild("api-gateway", 4), refused)
      await assert.rejects(client.cancelQueueItem(9), refused)
      await assert.rejects(client.deleteJob("api-gateway"), refused)
    }))

test("a redirect within Jenkins is how a stop succeeds", () =>
  withJenkins(redirectTo("/job/api-gateway/4/"), async (client, requests) => {
    assert.deepEqual(await client.stopBuild("api-gateway", 4), {
      stopped: true,
    })
    assert.deepEqual(requests.slice(-1), ["POST /job/api-gateway/4/stop"])
  }))

// Behind a proxy that ends TLS, Jenkins believes it is served over http://,
// and may name its own port.
for (const location of [
  "http://ci.example.com/job/api-gateway/4/",
  "http://ci.example.com:8080/job/api-gateway/4/",
])
  test(`a stop behind a TLS proxy succeeds on a redirect to ${location}`, async (t) => {
    t.mock.method(globalThis, "fetch", async (url: string) =>
      url.endsWith("/stop")
        ? new Response(null, { status: 302, headers: { location } })
        : new Response(null, { status: 404 }),
    )
    const client = new JenkinsClient("https://ci.example.com", "u", "t")
    assert.deepEqual(await client.stopBuild("api-gateway", 4), {
      stopped: true,
    })
  })

test("a job called login is not a login page", () =>
  withJenkins(redirectTo("/job/login/4/"), async (client) => {
    assert.deepEqual(await client.stopBuild("login", 4), { stopped: true })
  }))

test("a read redirected to a login page is an authentication error", () =>
  withJenkins(redirectTo("/login"), async (client) => {
    await assert.rejects(client.getQueue(), {
      status: 401,
      message: /login page/,
    })
  }))

test("cancelling a queue item accepts Jenkins' 204", () =>
  withJenkins(
    (_req, res) => res.writeHead(204).end(),
    async (client) => {
      assert.deepEqual(await client.cancelQueueItem(9), { cancelled: true })
    },
  ))

test("a trigger that times out says so, warns, and is sent once", () =>
  withJenkins(
    () => {},
    async (client, requests) => {
      await assert.rejects(client.triggerBuild("api-gateway"), {
        message: /no answer within 100 ms.*may still have acted/,
      })
      assert.equal(requests.filter((r) => r.startsWith("POST")).length, 1)
    },
    { timeout: 100, retries: 3 },
  ))

test("a refused connection names its cause, without the warning", async () => {
  const closed = createServer()
  await new Promise<void>((done) => closed.listen(0, "127.0.0.1", done))
  const { port } = closed.address() as AddressInfo
  await new Promise((done) => closed.close(done))
  const client = new JenkinsClient(`http://127.0.0.1:${port}`, "u", "t")
  await assert.rejects(client.triggerBuild("api-gateway"), (e: Error) => {
    assert.match(e.message, /ECONNREFUSED/)
    assert.doesNotMatch(e.message, /may still have acted/)
    return true
  })
})

test("a list parameter is sent as one field per value", async () => {
  const bodies: string[] = []
  await withJenkins(
    (req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        bodies.push(body)
        res.writeHead(201, { location: "/queue/item/1/" }).end()
      })
    },
    async (client) => {
      await client.triggerBuildWithParameters("api-gateway", {
        ENV: "dev",
        PLATFORM: ["web", "admin"],
        NOTE: "a,b",
      })
      // With no field at all, Jenkins would use the parameter's default.
      await client.triggerBuildWithParameters("api-gateway", { PLATFORM: [] })
    },
  )
  assert.deepEqual(bodies, [
    "ENV=dev&PLATFORM=web&PLATFORM=admin&NOTE=a%2Cb",
    "PLATFORM=",
  ])
})

test("triggerBuildWithJsonParameters posts JSON parameter form to /build", async () => {
  const seen: Array<{ method?: string; url?: string; body: string }> = []
  await withJenkins(
    (req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, body })
        res.writeHead(201, { location: "/queue/item/42/" }).end()
      })
    },
    async (client) => {
      const result = await client.triggerBuildWithJsonParameters("api-gateway", {
        branch: "release_qa",
        jdk: { selectedJDK: "JDK8" },
      })
      assert.deepEqual(result, { queued: true, location: "/queue/item/42/" })
      await assert.rejects(
        client.triggerBuildWithJsonParameters("api-gateway", {}),
        /params must not be empty/,
      )
    },
  )
  assert.equal(seen.length, 1)
  assert.equal(seen[0].method, "POST")
  assert.equal(seen[0].url, "/job/api-gateway/build")
  assert.deepEqual(JSON.parse(new URLSearchParams(seen[0].body).get("json")!), {
    parameter: [
      { name: "branch", value: "release_qa" },
      { name: "jdk", selectedJDK: "JDK8" },
    ],
  })
})
