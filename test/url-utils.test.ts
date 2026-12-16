import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUrl, ensureScheme, parseBuildSpecifier } from "../src/url-utils.js";

test('normalizeUrl adds missing //', () => {
  assert.equal(normalizeUrl('https:ci.example.com'), 'https://ci.example.com');
});

test('ensureScheme adds https when missing', () => {
  assert.equal(ensureScheme('ci.example.com'), 'https://ci.example.com');
});

test('parseBuildSpecifier job name', () => {
  const s = parseBuildSpecifier('my-job');
  assert.equal(s.type, 'job');
  assert.equal(s.job, 'my-job');
});

test('parseBuildSpecifier build url', () => {
  const s = parseBuildSpecifier('https://ci.example.com/job/my-job/123/');
  assert.equal(s.type, 'build-url');
  assert.equal(s.job, 'my-job');
  assert.equal(s.buildNumber, '123');
});

test('parseBuildSpecifier job url', () => {
  const s = parseBuildSpecifier('https://ci.example.com/job/my-job/');
  assert.equal(s.type, 'job-url');
  assert.equal(s.job, 'my-job');
});

test('parseBuildSpecifier keeps every folder of a nested url', () => {
  const at = (path) => parseBuildSpecifier(`https://ci.example.com${path}`);
  const build = at('/job/acme/job/team/job/api-gateway/42/console');
  assert.equal(build.type, 'build-url');
  assert.equal(build.job, 'acme/team/api-gateway');
  assert.equal(build.buildNumber, '42');
  const job = at('/jenkins/job/acme/job/api-gateway/');
  assert.equal(job.type, 'job-url');
  assert.equal(job.job, 'acme/api-gateway');
  const viewed = at('/job/acme/view/all/job/api-gateway/7/');
  assert.equal(viewed.job, 'acme/api-gateway');
  assert.equal(viewed.buildNumber, '7');
  assert.equal(at('/job/repo/job/feature%252Flogin/').job, 'repo/feature%2Flogin');
});
