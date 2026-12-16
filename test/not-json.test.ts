import test from "node:test"
import assert from "node:assert/strict"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { JenkinsClient } from "../src/jenkins-client.js"

type Answer = (res: ServerResponse) => void

const reply =
  (type: string | undefined, body: string, status = 200): Answer =>
  (res) =>
    res.writeHead(status, type ? { "content-type": type } : {}).end(body)

const page = reply("text/html", "<!DOCTYPE html><title>Sign in</title>")

const withServer = async (
  answer: Answer,
  run: (client: JenkinsClient, requests: string[]) => Promise<void>,
) => {
  const requests: string[] = []
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    if (req.url?.startsWith("/crumbIssuer")) return res.writeHead(404).end()
    answer(res)
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const { port } = server.address() as AddressInfo
  try {
    await run(new JenkinsClient(`http://127.0.0.1:${port}`, "u", "t"), requests)
  } finally {
    server.closeAllConnections()
    server.close()
  }
}

const reads: [string, (client: JenkinsClient) => Promise<unknown>][] = [
  ["listJobs", (c) => c.listJobs()],
  ["searchJobs", (c) => c.searchJobs("gateway")],
  ["searchJobsIncremental", (c) => c.searchJobsIncremental("")],
  ["listBuilds", (c) => c.listBuilds("api-gateway")],
  ["getBuild", (c) => c.getBuild("api-gateway", 7)],
  ["getPipelineStages", (c) => c.getPipelineStages("api-gateway", 7)],
  ["getTestReport", (c) => c.getTestReport("api-gateway", 7)],
  ["diagnoseBuild", (c) => c.diagnoseBuild("api-gateway", 7)],
  ["getQueue", (c) => c.getQueue()],
]

for (const [name, read] of reads)
  test(`${name} refuses a web page answered with a 200`, () =>
    withServer(page, async (client) => {
      await assert.rejects(read(client), (e: Error) => {
        assert.match(e.message, /without valid JSON \(text\/html\)/)
        assert.doesNotMatch(e.message, /Sign in<|Cannot reach/)
        return true
      })
    }))

for (const [name, answer] of [
  ["broken JSON", reply("application/json", '{"jobs": [')],
  ["an empty body", reply("application/json", "")],
  ["no content type and no JSON", reply(undefined, "hello")],
] as const)
  test(`${name} is an error, not an empty list`, () =>
    withServer(answer, async (client) => {
      await assert.rejects(client.listJobs(), /without valid JSON/)
    }))

test("JSON sent under another content type is still read", () =>
  withServer(
    reply("text/plain", '{"jobs":[{"name":"api-gateway"}]}'),
    async (client) => {
      assert.equal((await client.listJobs())[0].name, "api-gateway")
    },
  ))

test("a log that looks like a page is still a log", () =>
  withServer(page, async (client) => {
    assert.match(await client.getConsoleText("api-gateway", 7), /Sign in/)
  }))

test("a write answered with a web page does not claim success, and is sent once", () =>
  withServer(page, async (client, requests) => {
    const unsure = { status: 200, message: /did not confirm.*web page/ }
    await assert.rejects(client.triggerBuild("api-gateway"), unsure)
    assert.equal(requests.filter((r) => r.startsWith("POST")).length, 1)
    await assert.rejects(
      client.triggerBuildWithParameters("api-gateway", { A: "1" }),
      unsure,
    )
    await assert.rejects(client.stopBuild("api-gateway", 7), unsure)
    await assert.rejects(client.cancelQueueItem(9), unsure)
    await assert.rejects(client.deleteJob("api-gateway"), unsure)
  }))

test("a write answered with an empty 200 or a Location still succeeds", async () => {
  await withServer(reply("text/html", ""), async (client) => {
    assert.deepEqual(await client.updateJobConfig("api-gateway", "<x/>"), {
      jobName: "api-gateway",
      updated: true,
    })
  })
  await withServer(
    (res) =>
      res
        .writeHead(201, { "content-type": "text/html", location: "/queue/9/" })
        .end("<p>Created</p>"),
    async (client) => {
      assert.equal(
        (await client.triggerBuild("api-gateway")).location,
        "/queue/9/",
      )
    },
  )
})
