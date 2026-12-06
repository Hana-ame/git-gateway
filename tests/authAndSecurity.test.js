'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Settings, DEFAULT_BLOCKED_PATHS } = require('../src/config');
const { createGatewayServer } = require('../src/app');
const { decodeGitCQuoted, extractTouchedPaths } = require('../src/gitOps');

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 降级必须能解释原因：/health 的 content_store 一旦 degraded=true，就必须同时给出
// degraded_reason，否则运维只看到 mode=memory，无法区分「没配目录」和「目录不可写」。
// v3.3.0 的 health 白名单一度把 degraded_reason / last_error 漏掉，CI 的 Docker
// smoke 步骤（断言 degraded mode must explain why）因此恒红。

test('Per-contributor Patch Key Auth: JSON/text hot-reload, inline PATCH_KEYS, nickname binding, repo scope & fail-closed', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-keyauth-test-'));
  const bareRepoA = path.join(tmp, 'upstream', 'org', 'repo-a.git');
  const bareRepoB = path.join(tmp, 'upstream', 'org', 'repo-b.git');
  const seedWork = path.join(tmp, 'seed');
  const rulesFile = path.join(tmp, 'repos.txt');
  const jsonKeysFile = path.join(tmp, 'patch-keys.json');
  const txtKeysFile = path.join(tmp, 'patch-keys.txt');

  // Seed two local bare repos
  for (const bare of [bareRepoA, bareRepoB]) {
    fs.mkdirSync(bare, { recursive: true });
    execFileSync('git', ['init', '--bare', bare]);
  }
  execFileSync('git', ['init', seedWork]);
  execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
  execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
  fs.writeFileSync(path.join(seedWork, 'note.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: seedWork });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork });
  execFileSync('git', ['remote', 'add', 'originA', bareRepoA], { cwd: seedWork });
  execFileSync('git', ['remote', 'add', 'originB', bareRepoB], { cwd: seedWork });
  execFileSync('git', ['push', 'originA', 'main'], { cwd: seedWork });
  execFileSync('git', ['push', 'originB', 'main'], { cwd: seedWork });

  // Build a clean valid unified diff
  fs.writeFileSync(path.join(seedWork, 'note.txt'), 'v2\n');
  const validPatch = execFileSync('git', ['diff'], { cwd: seedWork, encoding: 'utf-8' });
  fs.writeFileSync(rulesFile, 'org/repo-a\norg/repo-b\n');

  // 1) JSON key file with repo scope + hot-reload
  fs.writeFileSync(
    jsonKeysFile,
    JSON.stringify({
      alice: { key: 'sk_alice_secret', repos: ['org/repo-a'] },
      bob: 'sk_bob_secret',
    }, null, 2),
  );

  const settingsJson = new Settings({
    githubWebBase: `file://${path.join(tmp, 'upstream')}`,
    githubToken: 'ghp_dummy',
    adminToken: 'admin-secret',
    tempDir: path.join(tmp, 'temp-json'),
    repoRulesFile: rulesFile,
    patchKeysFile: jsonKeysFile,
    useGhCli: false,
  });
  const srvJson = createGatewayServer(settingsJson);
  const urlJson = await listenServer(srvJson);

  try {
    // /health reports patch_auth without leaking any secret keys
    const healthText = await (await fetch(`${urlJson}/health`)).text();
    const health = JSON.parse(healthText);
    assert.equal(health.patch_auth.enabled, true);
    assert.equal(health.patch_auth.keys_count, 2);
    assert.equal(healthText.includes('sk_alice_secret'), false);
    assert.equal(healthText.includes('sk_bob_secret'), false);

    // Missing key -> 401
    const noKey = await fetch(`${urlJson}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      body: validPatch,
    });
    assert.equal(noKey.status, 401);

    // Wrong key -> 401
    const badKey = await fetch(`${urlJson}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_wrong' },
      body: validPatch,
    });
    assert.equal(badKey.status, 401);

    // Impersonating another nickname -> 403
    const spoof = await fetch(`${urlJson}/org/repo-a/patches?nickname=bob&base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_alice_secret' },
      body: validPatch,
    });
    assert.equal(spoof.status, 403);
    assert.equal((await spoof.json()).error, 'nickname mismatch');

    // Out-of-scope repo for alice -> 403
    const outOfScope = await fetch(`${urlJson}/org/repo-b/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_alice_secret' },
      body: validPatch,
    });
    assert.equal(outOfScope.status, 403);
    assert.equal((await outOfScope.json()).error, 'repo not allowed for contributor key');

    // Valid key with omitted nickname -> auto-fills alice and pushes alice/main
    const okAlice = await fetch(`${urlJson}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { 'X-Patch-Key': 'sk_alice_secret' },
      body: validPatch,
    });
    assert.equal(okAlice.status, 200);
    const okAliceJson = await okAlice.json();
    assert.equal(okAliceJson.ok, true);
    assert.equal(okAliceJson.nickname, 'alice');
    assert.equal(okAliceJson.target_branch, 'alice/main');

    // Hot-reload: revoke alice and add carol on disk without restart
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(
      jsonKeysFile,
      JSON.stringify([{ nickname: 'carol', key: 'sk_carol_new' }], null, 2),
    );
    const revokedAlice = await fetch(`${urlJson}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_alice_secret' },
      body: validPatch,
    });
    assert.equal(revokedAlice.status, 401);

    const okCarol = await fetch(`${urlJson}/org/repo-b/patches`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer sk_carol_new',
      },
      body: JSON.stringify({
        base_branch: 'main',
        message: 'carol patch',
        patch: validPatch,
        create_pr: false,
      }),
    });
    assert.equal(okCarol.status, 200);
    assert.equal((await okCarol.json()).target_branch, 'carol/main');
  } finally {
    await closeServer(srvJson);
  }

  // 2) Plain text key file (nickname=key [repos])
  fs.writeFileSync(txtKeysFile, '# contributors\ndave=sk_dave_txt org/repo-a\n');
  const settingsTxt = new Settings({
    githubWebBase: `file://${path.join(tmp, 'upstream')}`,
    githubToken: 'ghp_dummy',
    tempDir: path.join(tmp, 'temp-txt'),
    repoRulesFile: rulesFile,
    patchKeysFile: txtKeysFile,
    useGhCli: false,
  });
  const srvTxt = createGatewayServer(settingsTxt);
  const urlTxt = await listenServer(srvTxt);
  try {
    const okDave = await fetch(`${urlTxt}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_dave_txt' },
      body: validPatch,
    });
    assert.equal(okDave.status, 200);
    assert.equal((await okDave.json()).target_branch, 'dave/main');

    const denyDaveB = await fetch(`${urlTxt}/org/repo-b/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer sk_dave_txt' },
      body: validPatch,
    });
    assert.equal(denyDaveB.status, 403);
  } finally {
    await closeServer(srvTxt);
  }

  // 3) Fail-closed when PATCH_AUTH_REQUIRED=true and no keys configured -> 503
  const settingsClosed = new Settings({
    githubWebBase: `file://${path.join(tmp, 'upstream')}`,
    githubToken: 'ghp_dummy',
    tempDir: path.join(tmp, 'temp-closed'),
    repoRulesFile: rulesFile,
    patchAuthRequired: true,
    patchKeys: '',
    useGhCli: false,
  });
  const srvClosed = createGatewayServer(settingsClosed);
  const urlClosed = await listenServer(srvClosed);
  try {
    const res503 = await fetch(`${urlClosed}/org/repo-a/patches?base_branch=main&create_pr=false`, {
      method: 'POST',
      body: validPatch,
    });
    assert.equal(res503.status, 503);
  } finally {
    await closeServer(srvClosed);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});



test('Shared GITGW_PATCH_API_KEY anonymous mode: requires key when set, rejects ADMIN_TOKEN, allows caller-chosen nickname', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-sharedkey-test-'));
  const bareRepo = path.join(tmp, 'upstream', 'org', 'shared.git');
  const seedWork = path.join(tmp, 'seed');
  const rulesFile = path.join(tmp, 'repos.txt');

  fs.mkdirSync(bareRepo, { recursive: true });
  execFileSync('git', ['init', '--bare', bareRepo]);
  execFileSync('git', ['init', seedWork]);
  execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
  execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
  fs.writeFileSync(path.join(seedWork, 'a.txt'), 'v1\n');
  execFileSync('git', ['add', '.'], { cwd: seedWork });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork });
  execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: seedWork });
  execFileSync('git', ['push', 'origin', 'main'], { cwd: seedWork });

  fs.writeFileSync(path.join(seedWork, 'a.txt'), 'v2\n');
  const validPatch = execFileSync('git', ['diff'], { cwd: seedWork, encoding: 'utf-8' });
  fs.writeFileSync(rulesFile, 'org/shared\n');

  const settings = new Settings({
    githubWebBase: `file://${path.join(tmp, 'upstream')}`,
    githubToken: 'ghp_dummy',
    adminToken: 'admin-master-key',
    patchApiKey: 'shared-anon-key',
    tempDir: path.join(tmp, 'temp'),
    repoRulesFile: rulesFile,
    useGhCli: false,
  });
  const srv = createGatewayServer(settings);
  const url = await listenServer(srv);

  try {
    const healthText = await (await fetch(`${url}/health`)).text();
    const health = JSON.parse(healthText);
    assert.equal(health.patch_auth.enabled, true);
    assert.equal(health.patch_auth.shared_key_configured, true);
    assert.equal(healthText.includes('shared-anon-key'), false);

    // Missing key -> 401
    const r401 = await fetch(`${url}/org/shared/patches?nickname=anon1&base_branch=main&create_pr=false`, {
      method: 'POST',
      body: validPatch,
    });
    assert.equal(r401.status, 401);

    // Wrong key -> 401
    const rBad = await fetch(`${url}/org/shared/patches?nickname=anon1&base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer nope' },
      body: validPatch,
    });
    assert.equal(rBad.status, 401);

    // Shared key allows caller-chosen nickname (anonymous mode)
    const rShared = await fetch(`${url}/org/shared/patches?nickname=anon1&base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { 'X-Patch-Key': 'shared-anon-key' },
      body: validPatch,
    });
    assert.equal(rShared.status, 200);
    assert.equal((await rShared.json()).target_branch, 'anon1/main');

    // GG-P0-1: ADMIN_TOKEN must NOT be accepted on /patches
    const rAdmin = await fetch(`${url}/org/shared/patches?nickname=maintainer&base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-master-key' },
      body: validPatch,
    });
    assert.equal(rAdmin.status, 401);
  } finally {
    await closeServer(srv);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});



test('P0-1: owner/repo strict regex validation and non-crossing wildcard matching', () => {
  const { RepoRuleMatcher, isValidRepoSegment, fnmatchCase } = require('../src/config');

  // Valid segments
  assert.equal(isValidRepoSegment('alice'), true);
  assert.equal(isValidRepoSegment('my-org_1.2'), true);

  // Invalid segments: ., .., ?, #, @, control chars, leading punctuation
  for (const bad of ['', '.', '..', '.hidden', '-bad', 'a?b', 'a#b', 'a@b', 'a\nb', 'a\x00b', 'a/b', 'a'.repeat(101)]) {
    assert.equal(isValidRepoSegment(bad), false, `should reject segment: ${JSON.stringify(bad)}`);
  }

  // fnmatchCase: * must NOT cross /
  assert.equal(fnmatchCase('alice/demo', 'alice/*'), true);
  assert.equal(fnmatchCase('alice/demo/extra', 'alice/*'), false);
  assert.equal(fnmatchCase('alice/demo/extra', 'alice/**'), true);

  // RepoRuleMatcher & Settings path resolvers reject invalid owner/repo
  const matcher = new RepoRuleMatcher({ inlineRules: ['*/*'] });
  assert.equal(matcher.isAllowed('alice', 'demo'), true);
  assert.equal(matcher.isAllowed('..', 'demo'), false);
  assert.equal(matcher.isAllowed('alice', 'demo?foo=1'), false);
  assert.equal(matcher.isAllowed('alice@evil', 'demo'), false);

  const s = new Settings({ inlineRules: ['*/*'], useGhCli: false });
  assert.equal(s.resolveRepoPath('../secret'), null);
  assert.equal(s.resolveRepoPath('alice/demo#frag'), null);
  assert.equal(s.splitRepoAndSuffix('alice/..'), null);
  assert.equal(s.splitRepoAndSuffix('alice@evil/demo/todo'), null);
});


test('P1-1 & GG-P0-2: GITGW_TRUST_PROXY default false, inferBaseUrl trustedProxies + rightmost hop validation, and single-pass applyTemplate', () => {
  const { inferBaseUrl } = require('../src/app');
  const { applyTemplate } = require('../src/promptRenderer');

  const prev = process.env.GITGW_TRUST_PROXY;
  delete process.env.GITGW_TRUST_PROXY;
  try {
    const s = new Settings({ useGhCli: false });
    assert.equal(s.trustProxyHeaders, false);

    // Ignores X-Forwarded-* when trustProxyHeaders is false
    const u1 = inferBaseUrl(
      {
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8000', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.com' },
      },
      s
    );
    assert.equal(u1, 'http://127.0.0.1:8000');

    // When trustProxyHeaders is true, ONLY trusts X-Forwarded-* from trustedProxies and picks rightmost hop
    const sTrust = new Settings({ trustProxyHeaders: true, trustProxyHops: 1, trustedProxies: ['127.0.0.1'], useGhCli: false });
    assert.equal(
      inferBaseUrl(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:8000', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'gw.example.com:8443' },
        },
        sTrust
      ),
      'https://gw.example.com:8443'
    );
    // Untrusted socket IP must ignore X-Forwarded-Proto and X-Forwarded-Host
    assert.equal(
      inferBaseUrl(
        {
          socket: { remoteAddress: '203.0.113.5' },
          headers: { host: '127.0.0.1:8000', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'evil.com' },
        },
        sTrust
      ),
      'http://127.0.0.1:8000'
    );
    // Multi-value X-Forwarded-* must pick rightmost trusted hop, not leftmost client-spoofed value
    assert.equal(
      inferBaseUrl(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: {
            host: '127.0.0.1:8000',
            'x-forwarded-proto': 'http, https',
            'x-forwarded-host': 'evil.com, gw.example.com',
          },
        },
        sTrust
      ),
      'https://gw.example.com'
    );
    assert.equal(
      inferBaseUrl(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { host: '127.0.0.1:8000', 'x-forwarded-proto': 'javascript', 'x-forwarded-host': 'evil.com/inject' },
        },
        sTrust
      ),
      'http://127.0.0.1:8000'
    );
  } finally {
    if (prev !== undefined) process.env.GITGW_TRUST_PROXY = prev;
  }

  // Single-pass applyTemplate prevents double-expansion
  const rendered = applyTemplate('A={{OWNER}} B={{REPO}}', {
    OWNER: '{{REPO}}',
    REPO: 'SECRET_EXPANDED',
  });
  assert.equal(rendered, 'A={{REPO}} B=SECRET_EXPANDED');
});


test('P1-2 & P1-7: log redirect SSRF validation, GitHubClient 3xx error, and gitProxy manual redirect whitelist', async () => {
  const { GitHubClient, GitHubAPIError, isAllowedLogRedirectUrl } = require('../src/githubClient');

  // Log redirect URL checks
  assert.equal(isAllowedLogRedirectUrl('https://pipelines.actions.githubusercontent.com/log?sig=1', 'https://api.github.com'), true);
  assert.equal(isAllowedLogRedirectUrl('https://productionresultssa0.blob.core.windows.net/logs/1', 'https://api.github.com'), true);
  assert.equal(isAllowedLogRedirectUrl('http://127.0.0.1:9999/blob/1', 'http://127.0.0.1:9999'), true);
  assert.equal(isAllowedLogRedirectUrl('http://169.254.169.254/latest/meta-data/', 'https://api.github.com'), false);
  assert.equal(isAllowedLogRedirectUrl('https://169.254.169.254/latest/meta-data/', 'https://api.github.com'), false);
  assert.equal(isAllowedLogRedirectUrl('http://10.0.0.1/internal', 'https://api.github.com'), false);
  assert.equal(isAllowedLogRedirectUrl('https://evil.example.com/steal', 'https://api.github.com'), false);
  assert.equal(isAllowedLogRedirectUrl('http://pipelines.actions.githubusercontent.com/log', 'https://api.github.com'), false);

  // Mock upstream server for GitHubClient 3xx and gitProxy redirect whitelist
  const mockUpstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/repos/alice/demo/pulls') {
      res.writeHead(302, { Location: 'https://evil.example.com/pulls' });
      res.end();
      return;
    }
    if (u.pathname === '/alice/demo.git/info/refs') {
      res.writeHead(302, { Location: `${upstreamUrl}/alice/secret.git/info/refs?service=git-upload-pack` });
      res.end();
      return;
    }
    if (u.pathname === '/alice/ext.git/info/refs') {
      res.writeHead(302, { Location: 'https://evil.example.com/alice/demo.git/info/refs?service=git-upload-pack' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const upstreamUrl = await listenServer(mockUpstream);

  const settings = new Settings({
    githubApiBase: upstreamUrl,
    githubWebBase: upstreamUrl,
    inlineRules: ['alice/demo', 'alice/ext'],
    useGhCli: false,
  });
  const gh = new GitHubClient(settings);
  const gwServer = createGatewayServer(settings);
  const gwUrl = await listenServer(gwServer);

  try {
    // P1-7: _request throws GitHubAPIError on 3xx
    await assert.rejects(
      () => gh.listPrs('alice', 'demo'),
      (err) => err instanceof GitHubAPIError && err.statusCode === 502 && /redirect/i.test(err.message)
    );

    // P1-2: gitProxy rejects 3xx redirect to non-whitelisted repo with 403
    const r403 = await fetch(`${gwUrl}/alice/demo.git/info/refs?service=git-upload-pack`);
    assert.equal(r403.status, 403);

    // P1-2: gitProxy rejects 3xx redirect to untrusted origin with 502
    const r502 = await fetch(`${gwUrl}/alice/ext.git/info/refs?service=git-upload-pack`);
    assert.equal(r502.status, 502);
  } finally {
    await closeServer(gwServer);
    await closeServer(mockUpstream);
  }
});


test('P1-3, P1-4, P1-5, P1-8 & P2: git hardening, admin headers, store recovery, health redaction, CLI & models', async () => {
  const { GitPatchEngine, sanitizeGitError } = require('../src/gitOps');
  const { validateBranchName, validatePatchSubmission } = require('../src/models');
  const { ContentStore } = require('../src/store');
  const { parseCliArgs } = require('../index');

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-misc-test-'));

  try {
    // P1-3: validateBranchName rejects leading dash
    assert.throws(() => validateBranchName('-flag'), /invalid git branch name/);
    assert.throws(() => validateBranchName('--upload-pack=evil'), /invalid git branch name/);
    assert.equal(validateBranchName('feat/ok-1'), 'feat/ok-1');

    // P2: validatePatchSubmission rejects JSON arrays
    assert.throws(() => validatePatchSubmission([]), /must be an object/);

    // P2: parseCliArgs validates --port
    assert.throws(() => parseCliArgs(['node', 'index.js', '--port', 'abc']), /Invalid --port/);
    assert.throws(() => parseCliArgs(['node', 'index.js', '--port', '0']), /Invalid --port/);
    assert.throws(() => parseCliArgs(['node', 'index.js', '--port', '70000']), /Invalid --port/);
    assert.deepEqual(parseCliArgs(['node', 'index.js', '--port', '8080']), { port: 8080 });

    // P1-3 & P2: GitPatchEngine _gitEnv hardening, stale ggw-req-* cleanup, and token sanitization
    const workDir = path.join(tmp, 'temp', 'work');
    const staleDir = path.join(workDir, 'ggw-req-stale-123');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'dummy'), 'x');

    const s = new Settings({
      tempDir: path.join(tmp, 'temp'),
      githubToken: 'custom_secret_tok_999',
      adminToken: 'adm',
      contentDir: path.join(tmp, 'content'),
      inlineRules: ['alice/demo'],
      useGhCli: false,
    });
    const engine = new GitPatchEngine(s);
    assert.equal(fs.existsSync(staleDir), false, 'stale ggw-req-* dir must be cleaned up on startup');

    const env = engine._gitEnv({ withAuth: true });
    const kv = {};
    const cnt = Number(env.GIT_CONFIG_COUNT);
    for (let i = 0; i < cnt; i++) kv[env[`GIT_CONFIG_KEY_${i}`]] = env[`GIT_CONFIG_VALUE_${i}`];
    assert.equal(kv['core.hooksPath'], '/dev/null');
    assert.equal(kv['core.fsmonitor'], 'false');
    assert.equal(kv['protocol.ext.allow'], 'never');
    assert.equal(kv['core.symlinks'], 'false');

    const sanitized = sanitizeGitError(
      'fatal: failed ghp_AbCdEf123456 and github_pat_XYZ_987 and custom_secret_tok_999',
      'custom_secret_tok_999'
    );
    assert.equal(sanitized.includes('ghp_AbCdEf123456'), false);
    assert.equal(sanitized.includes('github_pat_XYZ_987'), false);
    assert.equal(sanitized.includes('custom_secret_tok_999'), false);

    // P1-8: ContentStore deep-clone rollback on write failure + runtime corruption quarantine
    const storeDir = path.join(tmp, 'store');
    const store = new ContentStore(storeDir);
    store.setGlobalPrompt('v1 prompt');
    const origWrite = store._writeAtomic.bind(store);
    store._writeAtomic = () => { throw new Error('disk full'); };
    assert.throws(() => store.setGlobalPrompt('v2 broken'), /disk full/);
    assert.equal(store.getGlobalPrompt().content, 'v1 prompt', 'memory state must not mutate on failed write');
    store._writeAtomic = origWrite;

    // Runtime corruption recovery with random suffix quarantine
    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(path.join(storeDir, 'content.json'), '{corrupted!!!');
    const recovered = store.getGlobalPrompt();
    assert.equal(recovered.is_default, true);
    const quarantined = fs.readdirSync(storeDir).filter((f) => /^content\.corrupt-\d{8}T\d{6}Z-[0-9a-f]{8}\.json$/.test(f));
    assert.equal(quarantined.length, 1);

    // P1-4 & P2: Admin security headers, URIError -> 400, /health hides host absolute paths
    const gwServer = createGatewayServer(s);
    const gwUrl = await listenServer(gwServer);
    try {
      const adminRes = await fetch(`${gwUrl}/admin/`, { headers: { Accept: 'text/html' } });
      assert.equal(adminRes.status, 200);
      assert.equal(adminRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(adminRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(adminRes.headers.get('cache-control'), 'no-store');
      assert.match(adminRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
      const adminHtml = await adminRes.text();
      assert.match(adminHtml, /encodeURIComponent/);

      // Malformed percent-encoding -> 400
      const badUri = await fetch(`${gwUrl}/%E0%A4%A`);
      assert.equal(badUri.status, 400);

      // /health must not leak host absolute paths
      const healthText = await (await fetch(`${gwUrl}/health`)).text();
      const health = JSON.parse(healthText);
      assert.equal(health.gh_config_dir, undefined);
      assert.equal(health.temp_dir, undefined);
      assert.equal(health.repo_rules_file, undefined);
      assert.equal(health.content_store.path, undefined);
      assert.equal(health.patch_auth.keys_file, undefined);
      assert.equal(healthText.includes(tmp), false, '/health must not leak host absolute paths');
    } finally {
      await closeServer(gwServer);
    }

    // P1-5: docker-compose.yml uses /home/node/.config/gh and 127.0.0.1 default bind
    const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf-8');
    assert.match(compose, /GH_CONFIG_DIR:\s*"\/home\/node\/\.config\/gh"/);
    assert.match(compose, /:\/home\/node\/\.config\/gh:ro/);
    assert.match(compose, /\$\{BIND_HOST:-127\.0\.0\.1\}:8000:8000/);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});


test('P1-3: Admin endpoint enforces progressive IP lockout (401 -> 429 on 4th failure)', async () => {
  const settings = new Settings({
    adminToken: 'real-admin-secret-123456',
    githubToken: 'ghp_test',
    allowedRepos: ['Hana-ame/demo'],
  });
  const srv = createGatewayServer(settings);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    const req = (tok) =>
      new Promise((resolve, reject) => {
        const r = http.request(
          { host: '127.0.0.1', port, path: '/admin/prompt', headers: { Authorization: 'Bearer ' + tok } },
          (resp) => {
            resp.resume();
            resp.on('end', () => resolve(resp.statusCode));
          }
        );
        r.on('error', reject);
        r.end();
      });
    assert.equal(await req('wrong1'), 401);
    assert.equal(await req('wrong2'), 401);
    assert.equal(await req('wrong3'), 401);
    assert.equal(await req('wrong4'), 429);
    assert.equal(await req('real-admin-secret-123456'), 429);
  } finally {
    srv.close();
  }
});



test('P1-3b: spoofed leftmost X-Forwarded-For cannot bypass admin IP lockout behind appending proxy', async () => {
  const settings = new Settings({
    adminToken: 'real-secret-token-1234',
    trustProxyHeaders: true,
    trustProxyHops: 1,
    trustedProxies: ['127.0.0.1', '::1'],
  });
  const { createGatewayHandler } = require('../src/app');
  const handler = createGatewayHandler(settings);
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    for (let i = 1; i <= 3; i++) {
      const r = await fetch(`http://127.0.0.1:${port}/admin/prompt`, {
        headers: {
          Authorization: 'Bearer wrong-token',
          'X-Forwarded-For': `198.51.100.${i}, 203.0.113.77`,
        },
      });
      assert.equal(r.status, 401);
    }
    const r4 = await fetch(`http://127.0.0.1:${port}/admin/prompt`, {
      headers: {
        Authorization: 'Bearer wrong-token',
        'X-Forwarded-For': '198.51.100.99, 203.0.113.77',
      },
    });
    assert.equal(r4.status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});



test('GG-P0-1: /patches enforces adminGuard progressive IP lockout (401 -> 429 on 4th failure) without repoPath bug', async () => {
  const settings = new Settings({
    adminToken: 'admin-master-token-123456',
    patchApiKey: 'valid-patch-key-123456',
    githubToken: 'ghp_test',
    inlineRules: ['alice/demo'],
    useGhCli: false,
  });
  const srv = createGatewayServer(settings);
  const url = await listenServer(srv);
  try {
    const postPatch = (key) =>
      fetch(`${url}/alice/demo/patches?nickname=bot1&base_branch=main&create_pr=false`, {
        method: 'POST',
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        body: 'diff --git a/a b/a\n',
      });

    // ADMIN_TOKEN must be rejected (401), counting toward lockout
    assert.equal((await postPatch('admin-master-token-123456')).status, 401);
    assert.equal((await postPatch('wrong-2')).status, 401);
    assert.equal((await postPatch('wrong-3')).status, 401);

    // 4th failed attempt triggers 429 lockout
    const r4 = await postPatch('wrong-4');
    assert.equal(r4.status, 429);
    const body4 = await r4.json();
    assert.equal(body4.repo, 'alice/demo');

    // Subsequent attempt even with valid patch key is locked with 429
    const r5 = await postPatch('valid-patch-key-123456');
    assert.equal(r5.status, 429);
  } finally {
    await closeServer(srv);
  }
});



test('GITGW_NO_AUTH & startup fail-closed validation: enforces strong GITGW_ADMIN_TOKEN by default, bypasses auth in NO_AUTH while preserving security guards', async () => {
  const { spawnSync } = require('node:child_process');
  const { validateStartup } = require('../index');
  const { isAllowedLogRedirectUrl } = require('../src/githubClient');

  // 1) GITGW_NO_AUTH only accepts true/1 (not yes/on)
  const savedNoAuth = process.env.GITGW_NO_AUTH;
  try {
    process.env.GITGW_NO_AUTH = 'yes';
    assert.equal(new Settings({ useGhCli: false }).noAuth, false);
    process.env.GITGW_NO_AUTH = 'on';
    assert.equal(new Settings({ useGhCli: false }).noAuth, false);
    process.env.GITGW_NO_AUTH = 'true';
    assert.equal(new Settings({ useGhCli: false }).noAuth, true);
    process.env.GITGW_NO_AUTH = '1';
    assert.equal(new Settings({ useGhCli: false }).noAuth, true);
  } finally {
    if (savedNoAuth === undefined) delete process.env.GITGW_NO_AUTH;
    else process.env.GITGW_NO_AUTH = savedNoAuth;
  }

  // 2) validateStartup fail-closed checks
  assert.throws(() => validateStartup(new Settings({ adminToken: '', noAuth: false, useGhCli: false })), /GITGW_ADMIN_TOKEN/);
  assert.throws(() => validateStartup(new Settings({ adminToken: 'short-token', noAuth: false, useGhCli: false })), /GITGW_ADMIN_TOKEN/);
  assert.throws(() => validateStartup(new Settings({ adminToken: 'change-me-123456789012345', noAuth: false, useGhCli: false })), /GITGW_ADMIN_TOKEN/);
  assert.equal(validateStartup(new Settings({ adminToken: 'strong-random-token-123456', noAuth: false, useGhCli: false })).ok, true);

  const noAuthCheck = validateStartup(new Settings({ adminToken: '', noAuth: true, useGhCli: false }));
  assert.equal(noAuthCheck.ok, true);
  assert.match(noAuthCheck.warning, /WARN: \[git-gateway\] RUNNING IN EXPLICIT NO-AUTH MODE \(CI\/SELF-TEST ONLY\)/);

  // 3) Process entrypoint index.js exits 1 when GITGW_ADMIN_TOKEN is missing/weak in default mode
  const resExit = spawnSync(process.execPath, [path.join(__dirname, '..', 'index.js')], {
    env: { ...process.env, GITGW_ADMIN_TOKEN: 'change-me-weak-token-12345', GITGW_NO_AUTH: 'false' },
    encoding: 'utf-8',
  });
  assert.equal(resExit.status, 1);
  assert.match(resExit.stderr, /GITGW_ADMIN_TOKEN/);

  // 4) Runtime behavior with noAuth: true
  const settings = new Settings({
    noAuth: true,
    adminToken: '',
    patchAuthRequired: true,
    patchApiKey: 'required-key',
    inlineRules: ['alice/demo'],
    useGhCli: false,
  });
  const srv = createGatewayServer(settings);
  const url = await listenServer(srv);
  try {
    // /health reports no_auth: true
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.no_auth, true);

    // /admin/* bypasses auth
    const adminPut = await fetch(`${url}/admin/prompt`, {
      method: 'PUT',
      body: 'no-auth global prompt',
    });
    assert.equal(adminPut.status, 200);

    // git-receive-pack read-only block MUST STILL be active
    const pushBlock = await fetch(`${url}/alice/demo.git/git-receive-pack`, { method: 'POST' });
    assert.equal(pushBlock.status, 403);

    // CI poisoning block MUST STILL be active (and /patches auth is bypassed so it reaches patch validation -> 403, not 401)
    const ciPoison = await fetch(`${url}/alice/demo/patches?nickname=bot1&base_branch=main&create_pr=false`, {
      method: 'POST',
      body: [
        'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml',
        'new file mode 100644',
        '--- /dev/null',
        '+++ b/.github/workflows/ci.yml',
        '@@ -0,0 +1 @@',
        '+name: pwn',
        '',
      ].join('\n'),
    });
    assert.equal(ciPoison.status, 403);

    // Log redirect SSRF check MUST STILL be active
    assert.equal(isAllowedLogRedirectUrl('http://169.254.169.254/latest/meta-data/', 'https://api.github.com'), false);
  } finally {
    await closeServer(srv);
  }
});



test('P1/P2 fixes: X-Real-IP gated by GITGW_TRUST_X_REAL_IP, gitOwner namespace gate, scoped git extraHeader, lowercase store keys, PR logs cap, VERSION & /fn/manage', async () => {
  const { VERSION } = require('../src/app');
  const { GitPatchEngine } = require('../src/gitOps');
  const { ContentStore } = require('../src/store');
  const { GitHubClient } = require('../src/githubClient');
  const { renderAdminHtml } = require('../src/adminUi');

  // 1) VERSION & adminUi /fn/manage link
  // 防漂移：/health 上报的版本必须与 package.json 一致（历史上 v3.0.1/v3.1.0/v3.1.1
  // 三次发布都忘了 bump，/health 一直报 3.0.0）。这里不写死版本号 —— 写死就变成
  // 每次发版都要改测试，反而把「版本对齐」降级成体力活。
  assert.equal(
    VERSION,
    `${require('../package.json').version}-node`,
    'src/app.js 的 VERSION 必须与 package.json 的 version 同步'
  );
  const html = renderAdminHtml();
  assert.match(html, /href="\/fn\/manage"/);
  assert.equal(html.includes('href="/manage/"'), false);

  // 2) Domain-scoped http.<githubWebBase>/.extraHeader in GitPatchEngine
  const s = new Settings({
    githubWebBase: 'https://github.com',
    githubToken: 'ghp_scoped_tok',
    inlineRules: ['Alice/Demo'],
    useGhCli: false,
  });
  const engine = new GitPatchEngine(s);
  const env = engine._gitEnv({ withAuth: true });
  const kv = {};
  for (let i = 0; i < Number(env.GIT_CONFIG_COUNT); i++) {
    kv[env[`GIT_CONFIG_KEY_${i}`]] = env[`GIT_CONFIG_VALUE_${i}`];
  }
  assert.equal(kv['http.extraHeader'], undefined, 'global http.extraHeader must not be used');
  assert.match(kv['http.https://github.com/.extraHeader'] || '', /^Authorization: Basic /);

  // 3) ContentStore normalizes repo keys to lowercase
  const store = new ContentStore(null);
  store.setTodo('Alice', 'Demo', '- lowercase key test');
  assert.equal(store.getTodo('alice', 'demo').content, '- lowercase key test');
  store.setRepoPrompt('ALICE', 'DEMO', 'prompt v1');
  assert.equal(store.getRepoPrompt('alice', 'demo').content, 'prompt v1');
  assert.equal(store.deleteRepoPrompt('alice', 'demo'), true);

  // 4) Single-user namespace route disabled when gitOwner is empty
  const srvNoOwner = createGatewayServer(s);
  const urlNoOwner = await listenServer(srvNoOwner);
  try {
    const nsHealth = await fetch(`${urlNoOwner}/Alice/health`);
    assert.equal(nsHealth.status, 403); // dispatched as repo Alice/health, not namespace health
  } finally {
    await closeServer(srvNoOwner);
  }

  // 5) X-Real-IP ignored by default (trustXRealIp: false) so spoofing X-Real-IP cannot bypass lockout
  const sXff = new Settings({
    adminToken: 'real-secret-token-1234',
    trustProxyHeaders: true,
    trustProxyHops: 1,
    trustedProxies: ['127.0.0.1', '::1'],
    trustXRealIp: false,
    useGhCli: false,
  });
  const srvXff = createGatewayServer(sXff);
  const urlXff = await listenServer(srvXff);
  try {
    for (let i = 1; i <= 3; i++) {
      const r = await fetch(`${urlXff}/admin/prompt`, {
        headers: {
          Authorization: 'Bearer wrong',
          'X-Real-IP': `198.51.100.${i}`,
          'X-Forwarded-For': '203.0.113.88',
        },
      });
      assert.equal(r.status, 401);
    }
    const r4 = await fetch(`${urlXff}/admin/prompt`, {
      headers: {
        Authorization: 'Bearer wrong',
        'X-Real-IP': '198.51.100.99',
        'X-Forwarded-For': '203.0.113.88',
      },
    });
    assert.equal(r4.status, 429);
  } finally {
    await closeServer(srvXff);
  }

  // 6) GitHubClient.getPrLogs caps job count (10) and total bytes (4 MiB)
  const mockJobs = Array.from({ length: 15 }, (_, idx) => ({
    id: idx + 1,
    name: `job-${idx + 1}`,
    status: 'completed',
    conclusion: 'success',
    steps: [],
  }));
  const mockGh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/repos/alice/demo/pulls/1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ number: 1, head: { sha: 'abc1234' } }));
      return;
    }
    if (u.pathname.endsWith('/actions/runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workflow_runs: [{ id: 10, workflow_id: 1, name: 'CI', run_number: 1, run_attempt: 1 }] }));
      return;
    }
    if (u.pathname.endsWith('/actions/runs/10/jobs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobs: mockJobs }));
      return;
    }
    if (u.pathname.includes('/actions/jobs/') && u.pathname.endsWith('/logs')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('x'.repeat(200) + '\n');
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  const mockGhUrl = await listenServer(mockGh);
  try {
    const gh = new GitHubClient(new Settings({ githubApiBase: mockGhUrl, useGhCli: false }));
    const resMaxJobs = await gh.getPrLogs('alice', 'demo', 1, { tail: 0, includeAll: true });
    assert.equal(resMaxJobs.job_count, 10, 'getPrLogs must cap job count to 10');
    assert.equal(resMaxJobs.truncated, true);

    const resMaxBytes = await gh.getPrLogs('alice', 'demo', 1, { tail: 0, includeAll: true, maxTotalBytes: 350 });
    assert.equal(resMaxBytes.truncated, true);
    assert.ok(resMaxBytes.job_count <= 2, 'getPrLogs must stop once total byte cap is reached');
  } finally {
    await closeServer(mockGh);
  }
});



test('Audit fixes: gitProxy strips Cookie, patchAuthGuard isolated from adminGuard, and base64 keys with ":" separator parse cleanly', async () => {
  const { parsePatchKeysText, parseInlinePatchKeys } = require('../src/patchAuth');
  const { createGatewayHandler } = require('../src/app');

  // 1. Base64 key containing '=' with ':' separator
  const textParsed = parsePatchKeysText('bob:YWJjMTIz== owner/repo1\nalice=sk_eq==\n');
  assert.equal(textParsed.length, 2);
  assert.equal(textParsed[0].nickname, 'bob');
  assert.equal(textParsed[0].key, 'YWJjMTIz==');
  assert.deepEqual(textParsed[0].repos, ['owner/repo1']);
  assert.equal(textParsed[1].nickname, 'alice');
  assert.equal(textParsed[1].key, 'sk_eq==');

  const inlineParsed = parseInlinePatchKeys('bob:YWJjMTIz==,alice=sk_eq==');
  assert.equal(inlineParsed.length, 2);
  assert.equal(inlineParsed[0].nickname, 'bob');
  assert.equal(inlineParsed[0].key, 'YWJjMTIz==');

  // 2. gitProxy strips Cookie header & patchAuthGuard is isolated from adminGuard
  let upstreamSeenCookie = null;
  const mockUpstream = http.createServer((req, res) => {
    upstreamSeenCookie = req.headers.cookie || null;
    res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
    res.end('001e# service=git-upload-pack\n0000');
  });
  let gw = null;
  try {
    const upstreamUrl = await listenServer(mockUpstream);
    const settings = new Settings({
      adminToken: 'audit_admin_secret_123456',
      patchKeys: 'bob:YWJjMTIz==',
      githubWebBase: upstreamUrl,
      githubApiBase: upstreamUrl,
      useGhCli: false,
      inlineRules: ['owner/repo1'],
    });
    gw = http.createServer(createGatewayHandler(settings));
    const gwUrl = await listenServer(gw);

    const proxyRes = await fetch(`${gwUrl}/owner/repo1.git/info/refs?service=git-upload-pack`, {
      headers: { Cookie: 'atlas_session=super_secret_token' },
    });
    assert.equal(proxyRes.status, 200);
    await proxyRes.text();
    assert.equal(upstreamSeenCookie, null, 'gitProxy must never forward Cookie header upstream');

    // 3. Valid patch key must NOT reset adminGuard lockout counter
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${gwUrl}/admin/prompt`, {
        headers: { 'X-Admin-Token': `wrong-admin-${i}` },
      });
      assert.equal(r.status, 401);
      await r.text();
    }
    const patchRes = await fetch(`${gwUrl}/owner/repo1/patches`, {
      method: 'POST',
      headers: { 'X-Patch-Key': 'YWJjMTIz==', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(patchRes.status, 400);
    await patchRes.text();

    const lockedRes = await fetch(`${gwUrl}/admin/prompt`, {
      headers: { 'X-Admin-Token': 'wrong-admin-4' },
    });
    assert.equal(lockedRes.status, 429, 'Valid patch key auth must not reset admin lockout counter');
    await lockedRes.text();
  } finally {
    if (gw) await closeServer(gw);
    await closeServer(mockUpstream);
  }
});
