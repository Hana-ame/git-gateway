'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { getClientIp } = require('../src/gate');
const { redactLogSecrets } = require('../src/githubClient');
const { readBoundedBody } = require('../src/gitProxy');
const { GitPatchEngine, PatchValidationError } = require('../src/gitOps');

test('AUDIT-GITGW-1: redactLogSecrets strips GitHub PATs, AWS keys, Bearer/Basic tokens, x-access-token, and PEM private keys', () => {
  const sample = [
    'token=ghp_1234567890abcdefghij1234567890abcd',
    'pat=github_pat_11ABCDEFGH0123456789_abcdefghijklmnop',
    'aws=AKIAIOSFODNN7EXAMPLE',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload',
    'Authorization: Basic dXNlcjpzZWNyZXRwYXNz',
    'https://x-access-token:ghs_secretTokenValue123456@github.com/org/repo.git',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const out = redactLogSecrets(sample);
  assert.ok(!out.includes('ghp_1234567890'));
  assert.ok(!out.includes('github_pat_11'));
  assert.ok(!out.includes('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(!out.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'));
  assert.ok(!out.includes('dXNlcjpzZWNyZXRwYXNz'));
  assert.ok(!out.includes('ghs_secretTokenValue123456'));
  assert.ok(!out.includes('MIIEowIBAAKCAQEA'));
  assert.ok(out.includes('[REDACTED_GH_TOKEN]'));
  assert.ok(out.includes('[REDACTED_AWS_KEY]'));
  assert.ok(out.includes('[REDACTED_PRIVATE_KEY]'));
});

test('AUDIT-GITGW-2: getClientIp ignores CF-Connecting-IP unless trustCfConnectingIp is explicitly enabled', () => {
  const req = {
    socket: { remoteAddress: '172.18.0.2' },
    headers: {
      'cf-connecting-ip': '203.0.113.99',
      'x-forwarded-for': '198.51.100.22',
    },
  };
  const baseSettings = {
    trustProxyHeaders: true,
    trustProxyHops: 1,
    trustedProxies: ['172.16.0.0/12'],
  };
  assert.equal(getClientIp(req, baseSettings), '198.51.100.22', 'CF-Connecting-IP must be ignored by default');
  assert.equal(
    getClientIp(req, { ...baseSettings, trustCfConnectingIp: true }),
    '203.0.113.99',
    'CF-Connecting-IP must be honoured when trustCfConnectingIp=true',
  );
});

test('AUDIT-GITGW-3: readBoundedBody enforces timeout and rejects on client abort', async () => {
  const slowReq = new EventEmitter();
  slowReq.headers = {};
  slowReq.destroy = () => { slowReq._destroyed = true; };
  await assert.rejects(
    () => readBoundedBody(slowReq, 1024, 30),
    /timeout/,
  );
  assert.equal(slowReq._destroyed, true);

  const abortReq = new EventEmitter();
  abortReq.headers = {};
  const p = readBoundedBody(abortReq, 1024, 5000);
  abortReq.emit('aborted');
  await assert.rejects(() => p, /aborted/);
});

test('AUDIT-GITGW-4: GitPatchEngine enforces global concurrency & queue cap with 429 PatchValidationError', async () => {
  const engine = new GitPatchEngine({
    tempDir: '/tmp/ggw-sem-test',
    maxConcurrentPatches: 1,
    maxQueuedPatches: 1,
    resolveGithubToken: () => '',
  });
  let releaseFirst;
  const firstHold = new Promise((r) => { releaseFirst = r; });

  const p1 = engine._withRepoLock('o', 'r1', () => firstHold);
  const p2 = engine._withRepoLock('o', 'r2', () => Promise.resolve('ok2'));
  const p3 = engine._withRepoLock('o', 'r3', () => Promise.resolve('ok3'));

  await assert.rejects(
    () => p3,
    (err) => err instanceof PatchValidationError && err.statusCode === 429,
  );
  releaseFirst('ok1');
  assert.equal(await p1, 'ok1');
  assert.equal(await p2, 'ok2');
});

