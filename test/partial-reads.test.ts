import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { JenkinsClient } from "../src/jenkins-client.js";

// Answers with the first route the URL contains; a number is a bare status.
const withJenkins = async (
  routes: [string, unknown][],
  run: (client: JenkinsClient, requests: string[]) => Promise<void>,
  opts: { retries?: number } = {},
) => {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    const url = decodeURIComponent(req.url!);
    requests.push(url);
    const answer = routes.find(([part]) => url.includes(part))?.[1] ?? 404;
    if (typeof answer === "number") return res.writeHead(answer).end();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(answer));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  try {
    await run(
      new JenkinsClient(`http://127.0.0.1:${port}`, "", "", {
        retryDelay: 0,
        ...opts,
      }),
      requests,
    );
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

const job = { builds: [{ number: 42 }, { number: 41 }] };

test("listBuilds throws when no build can be read", () =>
  withJenkins(
    [
      ["/job/api-gateway/4", 500],
      ["/job/api-gateway/api/json", job],
    ],
    async (client) => {
      await assert.rejects(client.listBuilds("api-gateway"), { status: 500 });
    },
  ));

test("listBuilds reports a build it had to leave out", () =>
  withJenkins(
    [
      ["/job/api-gateway/42/", { number: 42 }],
      ["/job/api-gateway/41/", 500],
      ["/job/api-gateway/api/json", job],
    ],
    async (client) => {
      const failed: number[] = [];
      const builds = await client.listBuilds("api-gateway", 10, {
        onFailure: (n) => failed.push(n),
      });
      assert.deepEqual(builds, [{ number: 42 }]);
      assert.deepEqual(failed, [41]);
    },
  ));

test("both searches report the folders they could not read", () =>
  withJenkins(
    [
      ["/job/acme/job/secret/", 500],
      ["/job/acme/api/json", { jobs: [{ name: "secret" }] }],
      ["/api/json?tree=jobs", { jobs: [{ name: "acme" }] }],
    ],
    async (client) => {
      const failed: string[] = [];
      const onFailure = (folder: string) => failed.push(folder);
      await client.searchJobs("", 50, { onFailure });
      await client.searchJobsIncremental("", { onFailure });
      assert.deepEqual(failed, ["acme/secret", "acme/secret"]);
    },
  ));

test("a broken test report does not cost the rest of the diagnosis", () =>
  withJenkins(
    [
      ["/5/api/json", { number: 5, result: "FAILURE", url: "http://x/" }],
      ["/5/wfapi", { stages: [{ id: "7", name: "Test", status: "FAILED" }] }],
      ["/node/7/wfapi/describe", { stageFlowNodes: [{ id: "8", name: "sh" }] }],
      ["/node/8/wfapi/log", { text: "ERROR: broke" }],
      ["/testReport", 500],
    ],
    async (client) => {
      const d = await client.diagnoseBuild("api-gateway", 5);
      assert.equal(d.failedStages[0].steps[0].logTail, "ERROR: broke");
      assert.equal(d.tests, null);
      assert.match(d.hints.join(), /test report unavailable \(HTTP 500/);
    },
  ));

test("asking for more than 9 retries gives 9, not none", () =>
  withJenkins(
    [["/queue", 503]],
    async (client, requests) => {
      await assert.rejects(client.getQueue());
      assert.equal(requests.length, 10);
    },
    { retries: 20 },
  ));
