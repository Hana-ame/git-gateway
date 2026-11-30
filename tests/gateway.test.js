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

test('Node git-gateway end-to-end: /repos, admin persistence, clone proxy guardrails, patch push, CI/logs, CI-poisoning & symlink block', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-node-test-'));
  const bareRepo = path.join(tmp, 'upstream', 'alice', 'demo.git');
  const seedWork = path.join(tmp, 'seed');
  const contentDir = path.join(tmp, 'content');
  const rulesFile = path.join(tmp, 'repos.txt');

  // 1. Create real local bare repo with initial commit on main
  fs.mkdirSync(bareRepo, { recursive: true });
  execFileSync('git', ['init', '--bare', bareRepo]);
  execFileSync('git', ['init', seedWork]);
  execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
  execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
  fs.writeFileSync(path.join(seedWork, 'hello.txt'), 'hello v1\n');
  execFileSync('git', ['add', '.'], { cwd: seedWork });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
  execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork });
  execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: seedWork });
  execFileSync('git', ['push', 'origin', 'main'], { cwd: seedWork });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: seedWork, encoding: 'utf-8' }).trim();

  fs.writeFileSync(rulesFile, 'alice/demo\nalice/secret\n!alice/secret\n');

  // 2. Local Mock GitHub API server (PRs, check-runs, workflow jobs, 302 redirected logs)
  const prs = [];
  let seenAuthOnBlob = false;
  const mockGh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/blob/job-101.log') {
      if (req.headers.authorization) seenAuthOnBlob = true;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('\x1B[31mERROR: boom\x1B[0m\nline2\n');
      return;
    }
    if (u.pathname === '/repos/alice/demo/pulls' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(prs));
      return;
    }
    if (u.pathname === '/repos/alice/demo/pulls' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const data = JSON.parse(body);
        const pr = {
          number: prs.length + 1,
          title: data.title,
          state: 'open',
          head: { ref: data.head, sha: 'deadbeef1234567' },
          base: { ref: data.base },
          html_url: `https://github.com/alice/demo/pull/${prs.length + 1}`,
        };
        prs.push(pr);
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(pr));
      });
      return;
    }
    if (u.pathname === '/repos/alice/demo/pulls/1' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(prs[0]));
      return;
    }
    if (u.pathname.endsWith('/check-runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ check_runs: [{ id: 1, name: 'ci', status: 'completed', conclusion: 'failure' }] }));
      return;
    }
    if (u.pathname.endsWith('/actions/runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workflow_runs: [{ id: 55, workflow_id: 1, name: 'CI', run_number: 1, run_attempt: 1 }] }));
      return;
    }
    if (u.pathname.endsWith('/actions/runs/55/jobs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jobs: [{ id: 101, name: 'test', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', conclusion: 'failure' }] }] }));
      return;
    }
    if (u.pathname === '/repos/alice/demo/actions/jobs/101/logs') {
      res.writeHead(302, { Location: `${mockGhUrl}/blob/job-101.log` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });

  const mockGhUrl = await listenServer(mockGh);

  const settings = new Settings({
    githubWebBase: `file://${path.join(tmp, 'upstream')}`,
    githubApiBase: mockGhUrl,
    githubToken: 'ghp_test_token',
    adminToken: 'admin-secret',
    contentDir,
    tempDir: path.join(tmp, 'temp'),
    repoRulesFile: rulesFile,
    repoAliases: { 'p/demo': 'alice/demo' },
    useGhCli: false,
  });

  const gwServer = createGatewayServer(settings);
  const gwUrl = await listenServer(gwServer);

  try {
    // A. /health & /repos
    const health = await (await fetch(`${gwUrl}/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.runtime, 'node');
    assert.equal(health.content_store.mode, 'file');

    const reposRes = await (await fetch(`${gwUrl}/repos`)).json();
    assert.equal(reposRes.count, 1);
    assert.equal(reposRes.repos[0].id, 'alice/demo');
    assert.deepEqual(reposRes.repos[0].aliases, ['p/demo']);

    // Explicitly excluded repo (!alice/secret) must reject direct requests with 403
    const secretTodo = await fetch(`${gwUrl}/alice/secret/todo`);
    assert.equal(secretTodo.status, 403);
    const secretPatch = await fetch(`${gwUrl}/alice/secret/patches`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'bot1', base_branch: 'main', message: 'nope', patch: 'diff --git a/a b/a\n' }),
    });
    assert.equal(secretPatch.status, 403);

    // Admin HTML UI serves on Accept: text/html without leaking token, while JSON API stays 401
    const adminHtml = await fetch(`${gwUrl}/admin/`, { headers: { Accept: 'text/html' } });
    assert.equal(adminHtml.status, 200);
    assert.match(adminHtml.headers.get('content-type') || '', /text\/html/);
    const adminHtmlBody = await adminHtml.text();
    assert.match(adminHtmlBody, /git-gateway/);
    assert.equal(adminHtmlBody.includes('admin-secret'), false);
    const adminApiCheck = await fetch(`${gwUrl}/admin/`, { headers: { Accept: 'application/json' } });
    assert.equal(adminApiCheck.status, 401);

    // B. Admin auth & persistence
    const unauth = await fetch(`${gwUrl}/admin/alice/demo/todo`, { method: 'PUT', body: '- task 1' });
    assert.equal(unauth.status, 401);

    const putTodo = await fetch(`${gwUrl}/admin/alice/demo/todo`, {
      method: 'PUT',
      headers: { Authorization: 'Bearer admin-secret' },
      body: '- task 1\n- task 2',
    });
    assert.equal(putTodo.status, 200);

    const todoMd = await (await fetch(`${gwUrl}/p/demo/todo`)).text();
    assert.match(todoMd, /task 1/);

    // C. Read-only clone proxy blocks git-receive-pack & HPP
    const pushBlock = await fetch(`${gwUrl}/alice/demo.git/git-receive-pack`, { method: 'POST' });
    assert.equal(pushBlock.status, 403);
    const hppBlock = await fetch(`${gwUrl}/alice/demo.git/info/refs?service=git-receive-pack&service=git-upload-pack`);
    assert.equal(hppBlock.status, 403);

    // D. CI poisoning (including octal-escaped C-quoted path) & symlink blocked with 403
    assert.equal(decodeGitCQuoted('".\\147ithub/workflows/ci.yml"'), '.github/workflows/ci.yml');
    const evilPatch = [
      'diff --git "a/.\\147ithub/workflows/ci.yml" "b/.\\147ithub/workflows/ci.yml"',
      'new file mode 100644',
      '--- /dev/null',
      '+++ "b/.\\147ithub/workflows/ci.yml"',
      '@@ -0,0 +1 @@',
      '+name: pwn',
      '',
    ].join('\n');
    assert.ok(extractTouchedPaths(evilPatch).includes('.github/workflows/ci.yml'));
    const evilRes = await fetch(`${gwUrl}/alice/demo/patches?nickname=bot1&base_branch=main`, {
      method: 'POST',
      body: evilPatch,
    });
    assert.equal(evilRes.status, 403);

    const symPatch = [
      'diff --git a/link.txt b/link.txt',
      'new file mode 120000',
      '--- /dev/null',
      '+++ b/link.txt',
      '@@ -0,0 +1 @@',
      '+/etc/passwd',
      '\\ No newline at end of file',
      '',
    ].join('\n');
    const symRes = await fetch(`${gwUrl}/alice/demo/patches?nickname=bot1&base_branch=main`, {
      method: 'POST',
      body: symPatch,
    });
    assert.equal(symRes.status, 403);

    // E. Valid patch -> push to bot1/main -> PR #1 created -> CI status & sanitized logs without token leak
    fs.writeFileSync(path.join(seedWork, 'hello.txt'), 'hello v2\n');
    const goodPatch = execFileSync('git', ['diff'], { cwd: seedWork, encoding: 'utf-8' });
    const pushRes = await fetch(`${gwUrl}/alice/demo/patches?nickname=bot1&base_branch=main&base_commit=${baseSha}&message=feat+v2`, {
      method: 'POST',
      body: goodPatch,
    });
    assert.equal(pushRes.status, 200);
    const pushJson = await pushRes.json();
    assert.equal(pushJson.status, 'pushed');
    assert.equal(pushJson.target_branch, 'bot1/main');
    assert.equal(pushJson.pr_number, 1);

    // Verify branch actually pushed to bare repo
    const pushedSha = execFileSync('git', ['rev-parse', 'refs/heads/bot1/main'], { cwd: bareRepo, encoding: 'utf-8' }).trim();
    assert.equal(pushedSha, pushJson.commit_sha);

    // Verify CI status & ANSI-stripped logs + NO Authorization forwarded on 302 redirect
    const ciJson = await (await fetch(`${gwUrl}/alice/demo/prs/1/ci`)).json();
    assert.equal(ciJson.overall_status, 'failed');
    assert.equal(ciJson.failed_jobs.length, 1);

    const logsTxt = await (await fetch(`${gwUrl}/alice/demo/prs/1/logs`)).text();
    assert.match(logsTxt, /ERROR: boom/);
    assert.ok(!logsTxt.includes('\x1B['), 'ANSI escapes must be stripped');
    assert.equal(seenAuthOnBlob, false, 'Authorization must never leak on 302 redirect');
  } finally {
    await closeServer(gwServer);
    await closeServer(mockGh);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});


test('SECURITY: patch blocklist covers indirect CI-execution surface', () => {
  const settings = new Settings({ reposFile: path.join(__dirname, '..', 'repos.txt.example') });

  // Direct workflow/action edits were already covered.
  for (const p of [
    '.github/workflows/ci.yml',
    '.github/workflows/nested/deploy.yml',
    '.github/actions/custom/action.yml',
    '.github/actions/custom/nested/action.yml',
  ]) {
    assert.equal(settings.isPatchPathBlocked(p), true, `${p} must stay blocked`);
  }

  // Indirect execution surface: CI code can be reached without touching
  // .github/ at all. Each of these must be blocked too.
  for (const p of [
    '.gitmodules',                 // adds a submodule that CI then checks out
    '.git/hooks/pre-commit',       // arbitrary code on the next local git op
    '.git/hooks/post-checkout',
    '.git/config',                 // could rewrite remotes / filters
    '.gitattributes',              // filter & diff drivers execute commands
    '.lfsconfig',                  // redirects Git LFS to an attacker endpoint
  ]) {
    assert.equal(settings.isPatchPathBlocked(p), true, `${p} must be blocked (indirect CI execution)`);
  }

  // Normal code changes must remain allowed — the blocklist must not be so
  // broad that it breaks legitimate pull requests.
  for (const p of [
    'src/index.js',
    'src/app.js',
    'package.json',
    'README.md',
    'Makefile',
    'scripts/test.sh',
    'test/fixtures/data.json',
    '.github/dependabot.yml',
  ]) {
    assert.equal(settings.isPatchPathBlocked(p), false, `${p} must NOT be blocked`);
  }

  // Path traversal is always blocked regardless of the list.
  assert.equal(settings.isPatchPathBlocked('../etc/passwd'), true);
  assert.equal(settings.isPatchPathBlocked('src/../../outside.txt'), true);
});


test('SECURITY: BLOCKED_PATCH_PATHS env is honoured and additive by default', () => {
  const reposFile = path.join(__dirname, '..', 'repos.txt.example');
  const saved = {
    pats: process.env.BLOCKED_PATCH_PATHS,
    mode: process.env.BLOCKED_PATCH_PATHS_MODE,
  };
  const restore = () => {
    if (saved.pats === undefined) delete process.env.BLOCKED_PATCH_PATHS;
    else process.env.BLOCKED_PATCH_PATHS = saved.pats;
    if (saved.mode === undefined) delete process.env.BLOCKED_PATCH_PATHS_MODE;
    else process.env.BLOCKED_PATCH_PATHS_MODE = saved.mode;
  };
  const defaultsCount = DEFAULT_BLOCKED_PATHS.length;

  try {
    // --- env is EXTEND mode by default: custom pattern is added, and the
    // --- built-in guard can never be accidentally shrunk by a typo.
    delete process.env.BLOCKED_PATCH_PATHS_MODE;
    process.env.BLOCKED_PATCH_PATHS = 'custom/secret/**';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.blockedPatchPaths.length, defaultsCount + 1);
      assert.equal(s.isPatchPathBlocked('custom/secret/x.txt'), true, 'custom env pattern must apply');
      // Regression: .env.example documented this variable for a long time while
      // the code never read it — operators got a silent no-op.
      assert.equal(s.isPatchPathBlocked('.gitmodules'), true, 'defaults must survive env extension');
    }

    // --- A value that omits the defaults must NOT weaken the guard.
    process.env.BLOCKED_PATCH_PATHS = 'only/this';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.isPatchPathBlocked('.github/workflows/ci.yml'), true, 'workflows stay blocked');
      assert.equal(s.isPatchPathBlocked('.gitmodules'), true, '.gitmodules stays blocked');
    }

    // --- Explicit replace mode is opt-in only.
    process.env.BLOCKED_PATCH_PATHS_MODE = 'replace';
    process.env.BLOCKED_PATCH_PATHS = 'only/**';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.blockedPatchPaths.length, 1);
      assert.equal(s.isPatchPathBlocked('.gitmodules'), false);
    }
  } finally {
    restore();
  }
});


test('SECURITY: explicitly configured GITHUB_TOKEN wins over host gh CLI credentials', () => {
  const reposFile = path.join(__dirname, '..', 'repos.txt.example');
  const saved = { gh: process.env.GITHUB_TOKEN, ghAlt: process.env.GH_TOKEN };
  const restore = () => {
    if (saved.gh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved.gh;
    if (saved.ghAlt === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved.ghAlt;
  };

  try {
    // CI sets GITHUB_TOKEN=dummy-token and expects source `env/arg`. Before the
    // fix, resolveGithubToken() only honoured the CONSTRUCTOR argument and let
    // the host `gh` credentials win, so /health reported `gh_hosts_yml` and the
    // gateway silently used the host token instead of the provided one.
    process.env.GITHUB_TOKEN = 'explicit-env-token';
    delete process.env.GH_TOKEN;
    {
      const s = new Settings({ reposFile });
      assert.equal(s.tokenSource(), 'env/arg', 'GITHUB_TOKEN from env must be used');
      assert.equal(s.resolveGithubToken(), 'explicit-env-token');
    }

    // GH_TOKEN is an accepted alias and must behave the same way.
    delete process.env.GITHUB_TOKEN;
    process.env.GH_TOKEN = 'alt-env-token';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.tokenSource(), 'env/arg', 'GH_TOKEN alias must be used');
      assert.equal(s.resolveGithubToken(), 'alt-env-token');
    }

    // The constructor argument still has the highest precedence.
    {
      const s = new Settings({ reposFile, githubToken: 'ctor-token' });
      assert.equal(s.tokenSource(), 'env/arg');
      assert.equal(s.resolveGithubToken(), 'ctor-token');
    }

    // With no explicit token, borrowing host gh credentials is still allowed.
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    {
      const s = new Settings({ reposFile });
      const source = s.tokenSource();
      assert.ok(
        ['gh_hosts_yml', 'gh_cli', 'none'].includes(source),
        `unexpected token source without explicit token: ${source}`
      );
    }
  } finally {
    restore();
  }
});

test('Settings resolves GitHub token from host gh hosts.yml without gh binary, falls back to env, and emits hint when missing', async () => {
  const tmpGh = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-gh-yml-'));
  const prevGh = process.env.GH_TOKEN;
  const prevGithub = process.env.GITHUB_TOKEN;
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;

  try {
    fs.writeFileSync(
      path.join(tmpGh, 'hosts.yml'),
      'github.com:\n    oauth_token: gho_borrowed_from_hosts_yml\n    user: tester\n',
      'utf-8'
    );
    const s1 = new Settings({ ghConfigDir: tmpGh, ghCliPath: 'nonexistent-gh-bin-xyz', useGhCli: true });
    assert.equal(s1.resolveGithubToken(), 'gho_borrowed_from_hosts_yml');
    assert.equal(s1.tokenSource(), 'gh_hosts_yml');
    assert.equal(s1.tokenHint(), null);

    // Missing hosts.yml + missing gh CLI -> falls back to env token
    process.env.GH_TOKEN = 'ghp_env_fallback_token';
    const emptyGh = path.join(tmpGh, 'empty');
    fs.mkdirSync(emptyGh);
    const s2 = new Settings({ ghConfigDir: emptyGh, ghCliPath: 'nonexistent-gh-bin-xyz', useGhCli: true });
    assert.equal(s2.resolveGithubToken(), 'ghp_env_fallback_token');
    assert.equal(s2.tokenSource(), 'env/arg');

    // Missing both -> clear hint
    delete process.env.GH_TOKEN;
    const s3 = new Settings({ ghConfigDir: emptyGh, ghCliPath: 'nonexistent-gh-bin-xyz', useGhCli: true });
    assert.equal(s3.resolveGithubToken(), '');
    assert.equal(s3.tokenSource(), 'none');
    assert.match(s3.tokenHint() || '', /GH_HOST_CONFIG_DIR|GH_TOKEN/);

    // Windows APPDATA\GitHub CLI hosts.yml auto-detection
    const { defaultGhConfigDir } = require('../src/config');
    const winDir = defaultGhConfigDir({
      platform: 'win32',
      env: { APPDATA: '/win/AppData/Roaming' },
      homeDir: '/win/Users/alice',
      existsFn: (p) => p.endsWith(path.join('GitHub CLI', 'hosts.yml')),
    });
    assert.equal(winDir, path.join('/win/AppData/Roaming', 'GitHub CLI'));
  } finally {
    if (prevGh === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = prevGh;
    if (prevGithub === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevGithub;
    await fsp.rm(tmpGh, { recursive: true, force: true });
  }
});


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


test('Shared PATCH_API_KEY anonymous mode: requires key when set, allows ADMIN_TOKEN & caller-chosen nickname', async () => {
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

    // ADMIN_TOKEN also passes through
    const rAdmin = await fetch(`${url}/org/shared/patches?nickname=maintainer&base_branch=main&create_pr=false`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-master-key' },
      body: validPatch,
    });
    assert.equal(rAdmin.status, 200);
    assert.equal((await rAdmin.json()).target_branch, 'maintainer/main');
  } finally {
    await closeServer(srv);
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});
