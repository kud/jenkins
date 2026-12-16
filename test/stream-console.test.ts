import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { JenkinsClient } from "../src/jenkins-client.js";

type Poll = (res: ServerResponse, poll: number, start: number) => void;

// `latest` is what lastBuild points at, read again on every request.
const follow = async (
  poll: Poll,
  opts: { build?: number | string; latest?: () => number } = {},
) => {
  const latest = opts.latest ?? (() => 42);
  const polls: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, "http://x");
    const json = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const [, build] = url.pathname.match(/^\/job\/api-gateway\/(\w+)\//) ?? [];
    if (url.pathname.endsWith("progressiveText")) {
      polls.push(`${build}?${url.searchParams.get("start")}`);
      return poll(res, polls.length, Number(url.searchParams.get("start")));
    }
    if (!build || build === "api")
      return json({ lastBuild: { number: latest() } });
    json({
      number: build === "lastBuild" ? latest() : Number(build),
      building: false,
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const client = new JenkinsClient(`http://127.0.0.1:${port}`, "", "", {
    timeout: 300,
  });
  const chunks: string[] = [];
  const retries: number[] = [];
  let error: (Error & { status?: number }) | undefined;
  try {
    await client.streamConsole(
      "api-gateway",
      opts.build as number,
      (c) => chunks.push(c),
      1,
      { onRetry: (n) => retries.push(n) },
    );
  } catch (e) {
    error = e as Error;
  } finally {
    server.closeAllConnections();
    server.close();
  }
  return { text: chunks.join(""), polls, retries, error };
};

const send = (
  res: ServerResponse,
  body: string | Buffer,
  size: number | null,
  more: boolean,
) => {
  if (size !== null) res.setHeader("x-text-size", String(size));
  if (more) res.setHeader("x-more-data", "true");
  res.end(body);
};

test("a permalink keeps following the build it first pointed at", async () => {
  let number = 42;
  const { text, polls } = await follow(
    (res, poll) => {
      number = 43;
      send(res, `line ${poll}\n`, poll * 7, poll < 3);
    },
    { build: "lastBuild", latest: () => number },
  );
  assert.equal(text, "line 1\nline 2\nline 3\n");
  assert.deepEqual(polls, ["42?0", "42?7", "42?14"]);
});

test("failed polls are retried without losing or repeating text", async () => {
  const { text, polls, retries, error } = await follow((res, poll) => {
    if (poll === 2) return void res.writeHead(502).end();
    if (poll === 3) return void res.destroy();
    send(res, poll === 1 ? "one\n" : "two\n", poll === 1 ? 4 : 8, poll === 1);
  });
  assert.equal(error, undefined);
  assert.equal(text, "one\ntwo\n");
  assert.deepEqual(polls, ["42?0", "42?4", "42?4", "42?4"]);
  assert.deepEqual(retries, [1, 2]);
});

test("a follow gives up after 8 failed polls in a row", async () => {
  const { text, polls, error } = await follow((res, poll) =>
    poll === 1 ? send(res, "one\n", 4, true) : void res.writeHead(502).end(),
  );
  assert.equal(text, "one\n");
  assert.equal(polls.length, 9);
  assert.match(error!.message, /8 failed attempts in a row \(HTTP 502/);
});

test("a refusal, or a first poll that fails, ends the follow at once", async () => {
  const refused = await follow((res, poll) =>
    poll === 1 ? send(res, "one\n", 4, true) : void res.writeHead(403).end(),
  );
  assert.equal(refused.polls.length, 2);
  assert.equal(refused.error!.status, 403);

  const first = await follow((res) => void res.writeHead(502).end());
  assert.equal(first.polls.length, 1);
  assert.match(first.error!.message, /HTTP 502 streaming logs/);
});

test("a character split between two polls is decoded whole", async () => {
  const bytes = Buffer.from("café ok\n");
  const { text } = await follow((res, poll) =>
    poll === 1
      ? send(res, bytes.subarray(0, 4), 4, true)
      : send(res, bytes.subarray(4), bytes.length, false),
  );
  assert.equal(text, "café ok\n");
});

test("a missing X-Text-Size does not replay the log", async () => {
  const log = "one\ntwo\n";
  const { text } = await follow((res, poll, start) =>
    send(res, log.slice(start, poll * 4), null, poll < 2),
  );
  assert.equal(text, log);
});
