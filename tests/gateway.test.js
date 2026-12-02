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
test('SECURITY/DIAG: /health content_store exposes degraded_reason whenever degraded', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-degraded-test-'));
  // 目录不可写：把一个普通文件当成 contentDir 的父级，mkdir 必然失败
  const blocker = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(blocker, 'x');
  const contentDir = path.join(blocker, 'content');
  const rulesFile = path.join(tmp, 'repos.txt');
  fs.writeFileSync(rulesFile, 'alice/*\n');

  const settings = new Settings({
    githubWebBase: 'https://github.com',
    githubToken: 'ghp_test_token',
    adminToken: 'admin-secret',
    contentDir,
    tempDir: path.join(tmp, 'temp'),
    repoRulesFile: rulesFile,
    useGhCli: false,
  });

  const server = createGatewayServer(settings);
  const url = await listenServer(server);
  try {
    const health = await (await fetch(`${url}/health`)).json();
    assert.equal(health.content_store.mode, 'memory', 'unwritable dir must degrade to memory');
    assert.equal(health.content_store.degraded, true);
    assert.equal(
      typeof health.content_store.degraded_reason,
      'string',
      'degraded mode must explain why'
    );
    assert.ok(
      health.content_store.degraded_reason.length > 0,
      'degraded_reason must not be an empty string'
    );
    assert.ok(
      health.content_store.degraded_reason.includes(contentDir),
      'degraded_reason must name the offending directory'
    );
  } finally {
    await closeServer(server);
  }
});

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


test('SECURITY: GITGW_BLOCKED_PATCH_PATHS env is honoured and additive by default', () => {
  const reposFile = path.join(__dirname, '..', 'repos.txt.example');
  const saved = {
    pats: process.env.GITGW_BLOCKED_PATCH_PATHS,
    mode: process.env.GITGW_BLOCKED_PATCH_PATHS_MODE,
  };
  const restore = () => {
    if (saved.pats === undefined) delete process.env.GITGW_BLOCKED_PATCH_PATHS;
    else process.env.GITGW_BLOCKED_PATCH_PATHS = saved.pats;
    if (saved.mode === undefined) delete process.env.GITGW_BLOCKED_PATCH_PATHS_MODE;
    else process.env.GITGW_BLOCKED_PATCH_PATHS_MODE = saved.mode;
  };
  const defaultsCount = DEFAULT_BLOCKED_PATHS.length;

  try {
    delete process.env.GITGW_BLOCKED_PATCH_PATHS_MODE;
    process.env.GITGW_BLOCKED_PATCH_PATHS = 'custom/secret/**';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.blockedPatchPaths.length, defaultsCount + 1);
      assert.equal(s.isPatchPathBlocked('custom/secret/x.txt'), true, 'custom env pattern must apply');
      assert.equal(s.isPatchPathBlocked('.gitmodules'), true, 'defaults must survive env extension');
    }

    process.env.GITGW_BLOCKED_PATCH_PATHS = 'only/this';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.isPatchPathBlocked('.github/workflows/ci.yml'), true, 'workflows stay blocked');
      assert.equal(s.isPatchPathBlocked('.gitmodules'), true, '.gitmodules stays blocked');
    }

    process.env.GITGW_BLOCKED_PATCH_PATHS_MODE = 'replace';
    process.env.GITGW_BLOCKED_PATCH_PATHS = 'only/**';
    {
      const s = new Settings({ reposFile });
      assert.equal(s.blockedPatchPaths.length, 1);
      assert.equal(s.isPatchPathBlocked('.gitmodules'), false);
    }
  } finally {
    restore();
  }
});


test('SECURITY: explicitly configured GITGW_GH_TOKEN wins over host gh CLI credentials', () => {
  const reposFile = path.join(__dirname, '..', 'repos.txt.example');
  const saved = {
    gw: process.env.GITGW_GH_TOKEN,
    gh: process.env.GITHUB_TOKEN,
    ghAlt: process.env.GH_TOKEN,
  };
  const restore = () => {
    if (saved.gw === undefined) delete process.env.GITGW_GH_TOKEN;
    else process.env.GITGW_GH_TOKEN = saved.gw;
    if (saved.gh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = saved.gh;
    if (saved.ghAlt === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved.ghAlt;
  };

  try {
    process.env.GITGW_GH_TOKEN = 'explicit-env-token';
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    {
      const s = new Settings({ reposFile });
      assert.equal(s.tokenSource(), 'env/arg', 'GITGW_GH_TOKEN from env must be used');
      assert.equal(s.resolveGithubToken(), 'explicit-env-token');
    }

    // Legacy GITHUB_TOKEN / GH_TOKEN are deprecated and must NOT be picked up
    delete process.env.GITGW_GH_TOKEN;
    process.env.GITHUB_TOKEN = 'legacy-github-token';
    process.env.GH_TOKEN = 'legacy-gh-token';
    {
      const s = new Settings({ reposFile, useGhCli: false });
      assert.equal(s.resolveGithubToken(), '');
      assert.equal(s.tokenSource(), 'none');
    }

    // The constructor argument still has the highest precedence.
    {
      const s = new Settings({ reposFile, githubToken: 'ctor-token' });
      assert.equal(s.tokenSource(), 'env/arg');
      assert.equal(s.resolveGithubToken(), 'ctor-token');
    }

    // With no explicit token, borrowing host gh credentials is still allowed.
    delete process.env.GITGW_GH_TOKEN;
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
  const prevGwGh = process.env.GITGW_GH_TOKEN;
  delete process.env.GITGW_GH_TOKEN;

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
    process.env.GITGW_GH_TOKEN = 'ghp_env_fallback_token';
    const emptyGh = path.join(tmpGh, 'empty');
    fs.mkdirSync(emptyGh);
    const s2 = new Settings({ ghConfigDir: emptyGh, ghCliPath: 'nonexistent-gh-bin-xyz', useGhCli: true });
    assert.equal(s2.resolveGithubToken(), 'ghp_env_fallback_token');
    assert.equal(s2.tokenSource(), 'env/arg');

    // Missing both -> clear hint
    delete process.env.GITGW_GH_TOKEN;
    const s3 = new Settings({ ghConfigDir: emptyGh, ghCliPath: 'nonexistent-gh-bin-xyz', useGhCli: true });
    assert.equal(s3.resolveGithubToken(), '');
    assert.equal(s3.tokenSource(), 'none');
    assert.match(s3.tokenHint() || '', /GITGW_GH_CONFIG_DIR|GITGW_GH_TOKEN/);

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
    if (prevGwGh === undefined) delete process.env.GITGW_GH_TOKEN; else process.env.GITGW_GH_TOKEN = prevGwGh;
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

test('P0-2: nested & case-insensitive blocked paths and gitlink (160000) rejection', async () => {
  const { GitPatchEngine } = require('../src/gitOps');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-p02-test-'));

  try {
    const s = new Settings({ tempDir: path.join(tmp, 'temp'), useGhCli: false });

    // Nested indirect CI surfaces & case-insensitive matching
    for (const p of [
      'sub/.gitattributes',
      'a/b/.gitmodules',
      'nested/.lfsconfig',
      'vendor/.git/config',
      'vendor/.git/hooks/pre-commit',
      '.GitHub/Workflows/CI.yml',
      '.GITMODULES',
      'SUB/.GitAttributes',
      'a/.GIT/HEAD',
    ]) {
      assert.equal(s.isPatchPathBlocked(p), true, `${p} must be blocked`);
    }

    // Gitlink (160000) patch rejected with 403
    const engine = new GitPatchEngine(s);
    const gitlinkPatch = [
      'diff --git a/submod b/submod',
      'new file mode 160000',
      'index 0000000..1234567',
      '--- /dev/null',
      '+++ b/submod',
      '@@ -0,0 +1 @@',
      '+Subproject commit 1234567890abcdef1234567890abcdef12345678',
      '',
    ].join('\n');

    await assert.rejects(
      () => engine.applyAndPush('alice', 'demo', {
        nickname: 'bot1',
        baseBranch: 'main',
        message: 'add submod',
        patchText: gitlinkPatch,
      }),
      (err) => err.statusCode === 403 && /gitlink/i.test(err.error)
    );
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('P0-3 & P2-1: PatchKeyStore fail-closed on reload failure, inline parse error, and trailing # comments', async () => {
  const { PatchKeyStore, parseInlinePatchKeys, parsePatchKeysText, safeTokenEqual } = require('../src/patchAuth');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-p03-test-'));
  const keysFile = path.join(tmp, 'keys.json');
  const missingFile = path.join(tmp, 'does-not-exist.json');

  try {
    // Inline PATCH_KEYS parse failure must throw
    assert.throws(() => parseInlinePatchKeys('{bad json'), /failed to parse inline PATCH_KEYS JSON/);
    assert.throws(() => parseInlinePatchKeys('invalid_entry_no_sep'), /invalid inline PATCH_KEYS/);

    // Trailing # comment parsing in text format
    const parsedTxt = parsePatchKeysText('alice=sk_aaa org/repo1,org/repo2 # trailing comment\nbob=sk_bbb # only comment\n');
    assert.equal(parsedTxt.length, 2);
    assert.deepEqual(parsedTxt[0].repos, ['org/repo1', 'org/repo2']);
    assert.deepEqual(parsedTxt[1].repos, []);

    // SHA-256 safeTokenEqual handles equal, unequal, and differing lengths
    assert.equal(safeTokenEqual('secret-token-123', 'secret-token-123'), true);
    assert.equal(safeTokenEqual('secret-token-123', 'short'), false);
    assert.equal(safeTokenEqual('', 'secret'), false);

    // Never loaded keysFile -> 503 fail-closed (never degrades to open)
    const neverLoaded = new PatchKeyStore({ keysFile: missingFile });
    const res503 = neverLoaded.authenticate({ headers: {} }, 'org', 'repo');
    assert.equal(res503.ok, false);
    assert.equal(res503.status, 503);

    // Valid load followed by corrupt hot-reload -> retains last good _fileEntries, never degrades to open
    fs.writeFileSync(keysFile, JSON.stringify({ alice: 'sk_alice_good' }));
    const store = new PatchKeyStore({ keysFile });
    assert.equal(store.authenticate({ headers: { authorization: 'Bearer sk_alice_good' } }, 'org', 'repo').ok, true);

    await new Promise((r) => setTimeout(r, 20));
    fs.writeFileSync(keysFile, '{broken json!!!');
    // Unauthenticated request MUST NOT be open (must be 401)
    const afterCorruptNoAuth = store.authenticate({ headers: {} }, 'org', 'repo');
    assert.equal(afterCorruptNoAuth.ok, false);
    assert.equal(afterCorruptNoAuth.status, 401);
    // Previously valid key still works via retained _fileEntries
    const afterCorruptValid = store.authenticate({ headers: { authorization: 'Bearer sk_alice_good' } }, 'org', 'repo');
    assert.equal(afterCorruptValid.ok, true);
    assert.equal(afterCorruptValid.nickname, 'alice');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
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

test('Bare cache reuse, credential safety, transient fetch error preservation, and startup worktree prune', async () => {
  const { GitPatchEngine } = require('../src/gitOps');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-bare-reuse-'));
  try {
    const upstreamRoot = path.join(tmp, 'upstream');
    const bareRepo = path.join(upstreamRoot, 'alice', 'demo.git');
    const seedWork = path.join(tmp, 'seed');
    fs.mkdirSync(bareRepo, { recursive: true });
    execFileSync('git', ['init', '--bare', bareRepo]);
    execFileSync('git', ['init', seedWork]);
    execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
    execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
    fs.writeFileSync(path.join(seedWork, 'hello.txt'), 'line1\n');
    execFileSync('git', ['add', '.'], { cwd: seedWork });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
    execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork });
    execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: seedWork });
    execFileSync('git', ['push', 'origin', 'main'], { cwd: seedWork });

    const tempDir = path.join(tmp, 'temp');
    const cacheDir = path.join(tmp, 'custom-bare-cache');
    const s = new Settings({
      githubWebBase: `file://${upstreamRoot}`,
      githubToken: 'ghp_secret_never_persist_123',
      tempDir,
      cacheDir,
      maxCachedRepos: 5,
      useGhCli: false,
    });
    assert.equal(s.cacheDir, path.resolve(cacheDir));
    assert.equal(s.maxCachedRepos, 5);

    const engine = new GitPatchEngine(s);
    const gitCalls = [];
    const origRunGit = engine._runGit.bind(engine);
    engine._runGit = async (args, opts) => {
      gitCalls.push(args[0]);
      return origRunGit(args, opts);
    };

    const patch1 = [
      'diff --git a/hello.txt b/hello.txt',
      '--- a/hello.txt',
      '+++ b/hello.txt',
      '@@ -1 +1,2 @@',
      ' line1',
      '+line2',
      '',
    ].join('\n');

    const r1 = await engine.applyAndPush('alice', 'demo', {
      nickname: 'bot1',
      baseBranch: 'main',
      message: 'first change',
      patchText: patch1,
    });
    assert.equal(r1.status, 'pushed');
    assert.equal(gitCalls.filter((c) => c === 'clone').length, 1, 'first run must bare-clone once');

    const cachedBare = engine._bareCachePath('alice', 'demo');
    assert.equal(fs.existsSync(path.join(cachedBare, 'HEAD')), true, 'bare cache must persist after request');
    assert.equal(fs.existsSync(path.join(cachedBare, '.ggw-last-used')), true, 'last-used stamp must exist');

    // Credentials must never be written into bare repo config
    const bareConfig = fs.readFileSync(path.join(cachedBare, 'config'), 'utf-8');
    assert.equal(bareConfig.includes('ghp_secret_never_persist_123'), false, 'token must not be persisted in .git/config');
    assert.equal(bareConfig.includes('extraHeader'), false, 'auth header must not be persisted in .git/config');

    // Temporary worktree directory must be removed
    const remainingWork = fs.readdirSync(engine.workDir).filter((e) => e.startsWith('ggw-wt-'));
    assert.equal(remainingWork.length, 0, 'ephemeral ggw-wt-* dir must be cleaned up');

    // Second applyAndPush must reuse bare cache via fetch --prune without re-cloning
    gitCalls.length = 0;
    const patch2 = [
      'diff --git a/hello.txt b/hello.txt',
      '--- a/hello.txt',
      '+++ b/hello.txt',
      '@@ -1,2 +1,3 @@',
      ' line1',
      ' line2',
      '+line3',
      '',
    ].join('\n');
    const r2 = await engine.applyAndPush('alice', 'demo', {
      nickname: 'bot1',
      baseBranch: 'main',
      message: 'second change',
      patchText: patch2,
    });
    assert.equal(r2.status, 'pushed');
    assert.equal(gitCalls.filter((c) => c === 'clone').length, 0, 'second run must reuse bare cache without cloning');
    assert.equal(gitCalls.filter((c) => c === 'fetch').length, 1, 'second run must fetch --prune into cached bare repo');

    // Transient network error during fetch must NOT delete healthy bare cache
    engine._runGit = async (args, opts) => {
      if (args[0] === 'fetch') {
        return { code: 128, output: 'fatal: unable to access https://github.com/alice/demo.git/: Could not resolve host: github.com' };
      }
      return origRunGit(args, opts);
    };
    await assert.rejects(
      () => engine.applyAndPush('alice', 'demo', {
        nickname: 'bot1',
        baseBranch: 'main',
        message: 'transient failure',
        patchText: patch2,
      }),
      (err) => err.statusCode === 502 && err.error === 'upstream fetch failed'
    );
    assert.equal(fs.existsSync(path.join(cachedBare, 'HEAD')), true, 'healthy bare cache must survive transient fetch failure');

    // Startup cleanup must remove stale ggw-wt-* dirs and prune dangling worktrees
    const staleWt = path.join(engine.workDir, 'ggw-wt-stale-999');
    fs.mkdirSync(staleWt, { recursive: true });
    const engine2 = new GitPatchEngine(s);
    assert.equal(fs.existsSync(staleWt), false, 'stale ggw-wt-* dir must be cleaned on startup');
    assert.equal(fs.existsSync(path.join(engine2._bareCachePath('alice', 'demo'), 'HEAD')), true);

    // docker-compose.yml includes CACHE_DIR and MAX_CACHED_REPOS
    const compose = fs.readFileSync(path.join(__dirname, '..', 'docker-compose.yml'), 'utf-8');
    assert.match(compose, /CACHE_DIR:\s*"\/var\/lib\/git-gateway\/bare-cache"/);
    assert.match(compose, /MAX_CACHED_REPOS:/);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Concurrent bare cache eviction skips actively referenced repositories', async () => {
  const { GitPatchEngine } = require('../src/gitOps');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-evict-race-'));
  try {
    const upstreamRoot = path.join(tmp, 'upstream');
    const makeUpstreamRepo = (owner, repo) => {
      const bareRepo = path.join(upstreamRoot, owner, `${repo}.git`);
      const seedWork = path.join(tmp, `seed-${owner}-${repo}`);
      fs.mkdirSync(bareRepo, { recursive: true });
      execFileSync('git', ['init', '--bare', bareRepo]);
      execFileSync('git', ['init', seedWork]);
      execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
      execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
      fs.writeFileSync(path.join(seedWork, 'f.txt'), `init ${repo}\n`);
      execFileSync('git', ['add', '.'], { cwd: seedWork });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
      execFileSync('git', ['branch', '-M', 'main'], { cwd: seedWork });
      execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: seedWork });
      execFileSync('git', ['push', 'origin', 'main'], { cwd: seedWork });
    };

    makeUpstreamRepo('org', 'repo-a');
    makeUpstreamRepo('org', 'repo-b');
    makeUpstreamRepo('org', 'repo-c');

    const s = new Settings({
      githubWebBase: `file://${upstreamRoot}`,
      tempDir: path.join(tmp, 'temp'),
      cacheDir: path.join(tmp, 'cache'),
      maxCachedRepos: 1,
      useGhCli: false,
    });
    const engine = new GitPatchEngine(s);

    // Pre-populate repo-a in cache
    const makePatch = (repoName, line) => [
      'diff --git a/f.txt b/f.txt',
      '--- a/f.txt',
      '+++ b/f.txt',
      '@@ -1 +1,2 @@',
      ` init ${repoName}`,
      `+${line}`,
      '',
    ].join('\n');

    await engine.applyAndPush('org', 'repo-a', {
      nickname: 'bot1',
      baseBranch: 'main',
      message: 'seed cache a',
      patchText: makePatch('repo-a', 'v1'),
    });
    const bareA = engine._bareCachePath('org', 'repo-a');
    assert.equal(fs.existsSync(bareA), true);

    // Pause repo-a mid-operation (after acquiring active cache ref and creating worktree)
    let releaseA;
    const aPaused = new Promise((resolve) => { releaseA = resolve; });
    let notifyAPaused;
    const waitForAPaused = new Promise((resolve) => { notifyAPaused = resolve; });

    const origTryApply = engine._tryApply.bind(engine);
    let pausedOnce = false;
    engine._tryApply = async (workdir, patchFile, useThreeWay) => {
      const res = await origTryApply(workdir, patchFile, useThreeWay);
      if (!pausedOnce) {
        pausedOnce = true;
        notifyAPaused();
        await aPaused;
      }
      return res;
    };

    // Start repo-a in background; it holds active ref on bareA
    const pA = engine.applyAndPush('org', 'repo-a', {
      nickname: 'bot2',
      baseBranch: 'main',
      message: 'concurrent a',
      patchText: makePatch('repo-a', 'v2'),
    });
    await waitForAPaused;

    // While repo-a is active, run repo-b which triggers _evictOldBareCaches() with maxCachedRepos=1
    const rB = await engine.applyAndPush('org', 'repo-b', {
      nickname: 'bot1',
      baseBranch: 'main',
      message: 'concurrent b',
      patchText: makePatch('repo-b', 'v1'),
    });
    assert.equal(rB.status, 'pushed');

    // bareA MUST NOT have been evicted while repo-a was actively using it
    assert.equal(fs.existsSync(bareA), true, 'active bare cache must not be evicted by concurrent repo');

    // Resume repo-a and confirm it completes cleanly
    releaseA();
    const rA = await pA;
    assert.equal(rA.status, 'pushed');
    assert.equal(engine._activeCacheDirs.size, 0, 'active cache refcount map must be empty after completion');

    // Now that repo-a and repo-b are both inactive, cloning repo-c must evict the older inactive caches down to maxCachedRepos=1
    await new Promise((r) => setTimeout(r, 20));
    const rC = await engine.applyAndPush('org', 'repo-c', {
      nickname: 'bot1',
      baseBranch: 'main',
      message: 'evict old inactive',
      patchText: makePatch('repo-c', 'v1'),
    });
    assert.equal(rC.status, 'pushed');
    const remainingCaches = fs.readdirSync(engine.cacheDir).filter((n) => n.endsWith('.git'));
    assert.equal(remainingCaches.length, 1, 'inactive caches exceeding maxCachedRepos must be evicted');
    assert.equal(fs.existsSync(engine._bareCachePath('org', 'repo-c')), true, 'most recently used repo-c must remain');
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Bare cache path keys are deterministic, case-insensitive, collision-free, and contained inside cacheDir', async () => {
  const { GitPatchEngine } = require('../src/gitOps');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-key-collision-'));
  try {
    const s = new Settings({
      tempDir: path.join(tmp, 'temp'),
      useGhCli: false,
    });
    assert.equal(s.cacheDir, path.join(path.resolve(tmp, 'temp'), 'bare-cache'), 'default cacheDir must be <tempDir>/bare-cache');
    assert.equal(s.maxCachedRepos, 50, 'default maxCachedRepos must be 50');

    const engine = new GitPatchEngine(s);

    // Classic separator-collision pair: "a__b"/"c" vs "a"/"b__c"
    const p1 = engine._bareCachePath('a__b', 'c');
    const p2 = engine._bareCachePath('a', 'b__c');
    assert.notEqual(p1, p2, 'distinct owner/repo pairs with __ must not collide');
    assert.match(path.basename(p1), /^a__b__c__[0-9a-f]{8}\.git$/);
    assert.match(path.basename(p2), /^a__b__c__[0-9a-f]{8}\.git$/);

    // Case-insensitivity matches _withRepoLock(.toLowerCase())
    assert.equal(
      engine._bareCachePath('Alice', 'Demo'),
      engine._bareCachePath('alice', 'demo'),
      'cache path must normalize case identically to _withRepoLock'
    );

    // Path containment assertion
    assert.equal(path.dirname(p1), engine.cacheDir);
    assert.equal(path.dirname(p2), engine.cacheDir);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});


test('GITGW_OWNER single-instance namespace: owner isolation and /<GITGW_OWNER> admin/repos/health/prompt/todo routes', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-owner-ns-'));
  const savedGwOwner = process.env.GITGW_OWNER;
  const savedOldOwner = process.env.GIT_OWNER;

  try {
    // Env var resolution: GITGW_OWNER only (legacy GIT_OWNER ignored)
    process.env.GITGW_OWNER = 'Hana-ame';
    delete process.env.GIT_OWNER;
    const envS1 = new Settings({ inlineRules: ['Hana-ame/*', 'other/*'], useGhCli: false });
    assert.equal(envS1.gitOwner, 'Hana-ame');
    assert.equal(envS1.isRepoAllowed('Hana-ame', 'demo'), true);
    assert.equal(envS1.isRepoAllowed('hana-ame', 'demo'), true);
    assert.equal(envS1.isRepoAllowed('other', 'demo'), false, 'GITGW_OWNER must reject other owners even when in rules');

    delete process.env.GITGW_OWNER;
    process.env.GIT_OWNER = 'LegacyOwner';
    const envS2 = new Settings({ inlineRules: ['*/*'], useGhCli: false });
    assert.equal(envS2.gitOwner, '', 'legacy GIT_OWNER must not be read');

    // Server with gitOwner='Hana-ame' and wildcard rule covering Hana-ame/* + other/secret
    delete process.env.GITGW_OWNER;
    delete process.env.GIT_OWNER;
    const settings = new Settings({
      gitOwner: 'Hana-ame',
      adminToken: 'owner-admin-secret',
      contentDir: path.join(tmp, 'content'),
      tempDir: path.join(tmp, 'temp'),
      inlineRules: ['Hana-ame/demo', 'Hana-ame/*', 'other/repo'],
      useGhCli: false,
    });
    const server = createGatewayServer(settings);
    const gwUrl = await listenServer(server);

    try {
      // 1) Owner isolation over HTTP
      const otherTodo = await fetch(`${gwUrl}/other/repo/todo`);
      assert.equal(otherTodo.status, 403);
      const otherHealth = await fetch(`${gwUrl}/other/health`);
      assert.equal(otherHealth.status, 403);
      const otherUi = await fetch(`${gwUrl}/other`, { headers: { Accept: 'text/html' } });
      assert.equal(otherUi.status, 404);

      // 2) Admin UI HTML served at /<GIT_OWNER>, /<GIT_OWNER>/, /<GIT_OWNER>/admin, and /admin
      for (const uiPath of ['/Hana-ame', '/Hana-ame/', '/Hana-ame/admin', '/admin']) {
        const uiRes = await fetch(`${gwUrl}${uiPath}`, { headers: { Accept: 'text/html' } });
        assert.equal(uiRes.status, 200, `${uiPath} must serve Admin UI HTML`);
        assert.match(uiRes.headers.get('content-type') || '', /text\/html/);
        const html = await uiRes.text();
        assert.match(html, /BASE_PREFIX/);
        assert.equal(html.includes('owner-admin-secret'), false);
      }

      // 2b) Namespace root without an HTML Accept header behaves like '/' (service descriptor),
      //     so programmatic clients can probe /<GIT_OWNER> directly instead of hitting 404.
      const ownerRootJson = await fetch(`${gwUrl}/Hana-ame`);
      assert.equal(ownerRootJson.status, 200);
      assert.match(ownerRootJson.headers.get('content-type') || '', /application\/json/);
      const ownerRootBody = await ownerRootJson.json();
      assert.equal(ownerRootBody.service, 'git-gateway');
      assert.equal(ownerRootBody.git_owner, 'Hana-ame');
      assert.match(JSON.stringify(ownerRootBody), /\/Hana-ame\/repos/);

      // 3) /<GIT_OWNER>/health and /health return updated local_storage description (not confused with repo name 'health')
      for (const hPath of ['/Hana-ame/health', '/health']) {
        const hRes = await fetch(`${gwUrl}${hPath}`);
        assert.equal(hRes.status, 200);
        const hJson = await hRes.json();
        assert.equal(hJson.ok, true);
        assert.equal(hJson.git_owner, 'Hana-ame');
        assert.equal(hJson.local_storage, 'persistent bare repo cache + ephemeral git worktrees');
      }

      // 4) /<GIT_OWNER>/repos filters out other/repo and is not confused with repo name 'repos'
      const reposRes = await fetch(`${gwUrl}/Hana-ame/repos`);
      assert.equal(reposRes.status, 200);
      const reposJson = await reposRes.json();
      assert.equal(reposJson.ok, true);
      assert.equal(reposJson.count, 1);
      assert.equal(reposJson.repos[0].id, 'Hana-ame/demo');

      // 5) /<GIT_OWNER>/admin/prompt (auth check + PUT/GET)
      const unauthPrompt = await fetch(`${gwUrl}/Hana-ame/admin/prompt`);
      assert.equal(unauthPrompt.status, 401);

      const putGlobal = await fetch(`${gwUrl}/Hana-ame/admin/prompt`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer owner-admin-secret' },
        body: 'Global prompt under Hana-ame namespace',
      });
      assert.equal(putGlobal.status, 200);
      const getGlobal = await (await fetch(`${gwUrl}/Hana-ame/admin/prompt`, {
        headers: { Authorization: 'Bearer owner-admin-secret' },
      })).json();
      assert.equal(getGlobal.ok, true);
      assert.equal(getGlobal.content, 'Global prompt under Hana-ame namespace');

      // 6) /<GIT_OWNER>/admin/<repo>/todo and /<GIT_OWNER>/admin/<repo>/prompt + compatibility path /<GIT_OWNER>/admin/<GIT_OWNER>/<repo>/prompt
      const putTodo = await fetch(`${gwUrl}/Hana-ame/admin/demo/todo`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer owner-admin-secret' },
        body: '- [ ] namespace todo item',
      });
      assert.equal(putTodo.status, 200);
      const getTodoAdmin = await (await fetch(`${gwUrl}/Hana-ame/admin/demo/todo`, {
        headers: { Authorization: 'Bearer owner-admin-secret' },
      })).json();
      assert.equal(getTodoAdmin.ok, true);
      assert.equal(getTodoAdmin.repo, 'Hana-ame/demo');
      assert.match(getTodoAdmin.content, /namespace todo item/);

      const getTodoPublic = await (await fetch(`${gwUrl}/Hana-ame/demo/todo`)).text();
      assert.match(getTodoPublic, /namespace todo item/);

      const putRepoPrompt = await fetch(`${gwUrl}/Hana-ame/admin/demo/prompt`, {
        method: 'PUT',
        headers: { Authorization: 'Bearer owner-admin-secret' },
        body: 'Repo-specific prompt for demo',
      });
      assert.equal(putRepoPrompt.status, 200);

      const getRepoPromptCompat = await (await fetch(`${gwUrl}/Hana-ame/admin/Hana-ame/demo/prompt`, {
        headers: { Authorization: 'Bearer owner-admin-secret' },
      })).json();
      assert.equal(getRepoPromptCompat.ok, true);
      assert.equal(getRepoPromptCompat.content, 'Repo-specific prompt for demo');

      const delRepoPrompt = await fetch(`${gwUrl}/Hana-ame/admin/demo/prompt`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer owner-admin-secret' },
      });
      assert.equal(delRepoPrompt.status, 200);
      assert.equal((await delRepoPrompt.json()).deleted_override, true);
    } finally {
      await closeServer(server);
    }
  } finally {
    if (savedGwOwner === undefined) delete process.env.GITGW_OWNER; else process.env.GITGW_OWNER = savedGwOwner;
    if (savedOldOwner === undefined) delete process.env.GIT_OWNER; else process.env.GIT_OWNER = savedOldOwner;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('Patch submission with omitted base_branch: defaults to defaultBaseBranch, auto-detects remote default branch (master), and preserves strict validation', async () => {
  const { validatePatchSubmission } = require('../src/models');
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ggw-opt-branch-'));

  try {
    // Unit checks on validatePatchSubmission
    const defaulted = validatePatchSubmission({ nickname: 'bot1', patch: 'diff --git a/a b/a\n' });
    assert.equal(defaulted.base_branch, 'main');
    assert.equal(defaulted.base_branch_explicit, false);

    const customDefault = validatePatchSubmission({ nickname: 'bot1', base_branch: '  ', patch: 'diff --git a/a b/a\n' }, 'develop');
    assert.equal(customDefault.base_branch, 'develop');
    assert.equal(customDefault.base_branch_explicit, false);

    assert.throws(
      () => validatePatchSubmission({ nickname: 'bot1', base_branch: '-flag-injection', patch: 'diff --git a/a b/a\n' }),
      /invalid git branch name/
    );

    // Seed two local bare repos: one on 'main', one on 'master' (simulating non-main default branch)
    const upstreamRoot = path.join(tmp, 'upstream');
    const makeRepo = (repoName, branchName) => {
      const bareRepo = path.join(upstreamRoot, 'Hana-ame', `${repoName}.git`);
      const seedWork = path.join(tmp, `seed-${repoName}`);
      fs.mkdirSync(bareRepo, { recursive: true });
      execFileSync('git', ['init', '--bare', bareRepo]);
      execFileSync('git', ['symbolic-ref', 'HEAD', `refs/heads/${branchName}`], { cwd: bareRepo });
      execFileSync('git', ['init', seedWork]);
      execFileSync('git', ['config', 'user.name', 'Seed'], { cwd: seedWork });
      execFileSync('git', ['config', 'user.email', 'seed@example.com'], { cwd: seedWork });
      fs.writeFileSync(path.join(seedWork, 'file.txt'), 'v1\n');
      execFileSync('git', ['add', '.'], { cwd: seedWork });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: seedWork });
      execFileSync('git', ['branch', '-M', branchName], { cwd: seedWork });
      execFileSync('git', ['remote', 'add', 'origin', bareRepo], { cwd: seedWork });
      execFileSync('git', ['push', 'origin', branchName], { cwd: seedWork });
      fs.writeFileSync(path.join(seedWork, 'file.txt'), 'v2\n');
      const patch = execFileSync('git', ['diff'], { cwd: seedWork, encoding: 'utf-8' });
      return { bareRepo, patch };
    };

    const mainRepo = makeRepo('main-repo', 'main');
    const masterRepo = makeRepo('master-repo', 'master');

    const settings = new Settings({
      gitOwner: 'Hana-ame',
      githubWebBase: `file://${upstreamRoot}`,
      githubToken: 'ghp_dummy',
      defaultBaseBranch: 'main',
      tempDir: path.join(tmp, 'temp'),
      inlineRules: ['Hana-ame/main-repo', 'Hana-ame/master-repo'],
      useGhCli: false,
    });
    const server = createGatewayServer(settings);
    const gwUrl = await listenServer(server);

    try {
      // 1) JSON submission with only nickname + patch (no base_branch, no message) against main-repo
      const resMain = await fetch(`${gwUrl}/Hana-ame/main-repo/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'bot1',
          patch: mainRepo.patch,
          create_pr: false,
        }),
      });
      assert.equal(resMain.status, 200);
      const jsonMain = await resMain.json();
      assert.equal(jsonMain.ok, true);
      assert.equal(jsonMain.status, 'pushed');
      assert.equal(jsonMain.base_branch, 'main');
      assert.equal(jsonMain.target_branch, 'bot1/main');

      // 2) JSON submission with omitted base_branch against master-only repo -> auto-detects 'master'
      const resMaster = await fetch(`${gwUrl}/Hana-ame/master-repo/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'bot2',
          patch: masterRepo.patch,
          create_pr: false,
        }),
      });
      assert.equal(resMaster.status, 200);
      const jsonMaster = await resMaster.json();
      assert.equal(jsonMaster.ok, true);
      assert.equal(jsonMaster.status, 'pushed');
      assert.equal(jsonMaster.base_branch, 'master');
      assert.equal(jsonMaster.target_branch, 'bot2/master');

      const pushedMasterSha = execFileSync('git', ['rev-parse', 'refs/heads/bot2/master'], {
        cwd: masterRepo.bareRepo,
        encoding: 'utf-8',
      }).trim();
      assert.equal(pushedMasterSha, jsonMaster.commit_sha);

      // 3) Raw patch submission without base_branch query param
      const resRaw = await fetch(`${gwUrl}/Hana-ame/master-repo/patches?nickname=bot3&create_pr=false`, {
        method: 'POST',
        body: masterRepo.patch,
      });
      assert.equal(resRaw.status, 200);
      const jsonRaw = await resRaw.json();
      assert.equal(jsonRaw.base_branch, 'master');
      assert.equal(jsonRaw.target_branch, 'bot3/master');

      // 4) Explicit invalid base_branch starting with '-' is still rejected with 400
      const resBad = await fetch(`${gwUrl}/Hana-ame/main-repo/patches`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nickname: 'bot1',
          base_branch: '--upload-pack=evil',
          patch: mainRepo.patch,
          create_pr: false,
        }),
      });
      assert.equal(resBad.status, 400);
    } finally {
      await closeServer(server);
    }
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
  assert.equal(VERSION, '3.3.0-node');
  // 防漂移：/health 上报的版本必须与 package.json 一致（历史上 v3.0.1/v3.1.0/v3.1.1
  // 三次发布都忘了 bump，/health 一直报 3.0.0）。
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


test('v13-lock-content-lock: ContentStore._mutate uses .content.lock and recovers stale lock files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgw-lock-'));
  try {
    const { ContentStore } = require('../src/store');
    const store = new ContentStore(dir);
    const lockPath = path.join(dir, '.content.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000 }));
    const oldDate = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldDate, oldDate);

    const updated = store.setRepoPrompt('alice', 'demo', 'Stale lock recovery prompt');
    assert.equal(updated.content, 'Stale lock recovery prompt');
    assert.equal(store.getRepoPrompt('alice', 'demo').content, 'Stale lock recovery prompt');
    assert.equal(fs.existsSync(lockPath), false, '.content.lock must be removed after mutation');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v13-lock-concurrent-store: multi-instance ContentStore mutations serialize cleanly via .content.lock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgw-concurrent-'));
  try {
    const { ContentStore } = require('../src/store');
    const s1 = new ContentStore(dir);
    const s2 = new ContentStore(dir);
    s1.setGlobalPrompt('global-v1');
    s2.setRepoPrompt('alice', 'repo-a', 'prompt-a');
    s1.setRepoPrompt('alice', 'repo-b', 'prompt-b');
    s2.setTodo('alice', 'repo-a', '- [ ] verify lock');

    const reader = new ContentStore(dir);
    assert.equal(reader.getGlobalPrompt().content, 'global-v1');
    assert.equal(reader.getRepoPrompt('alice', 'repo-a').content, 'prompt-a');
    assert.equal(reader.getRepoPrompt('alice', 'repo-b').content, 'prompt-b');
    assert.equal(reader.getTodo('alice', 'repo-a').content, '- [ ] verify lock');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('v13-lock-ci-ttl-cache: getPrCiStatus caches responses for 15s and bypasses when bypassCache is set', async () => {
  const { GitHubClient } = require('../src/githubClient');
  let prCalls = 0;
  let runCalls = 0;
  const mockGh = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/repos/alice/demo/pulls/42') {
      prCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ number: 42, head: { sha: 'deadbeef' } }));
      return;
    }
    if (u.pathname.endsWith('/actions/runs')) {
      runCalls += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        workflow_runs: [{ id: 100, name: 'CI', status: 'completed', conclusion: 'success', html_url: 'https://example.invalid/run/100' }],
      }));
      return;
    }
    if (u.pathname.endsWith('/check-runs')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ check_runs: [] }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  const mockGhUrl = await listenServer(mockGh);
  try {
    const gh = new GitHubClient(new Settings({ githubApiBase: mockGhUrl, useGhCli: false }));
    const first = await gh.getPrCiStatus('alice', 'demo', 42);
    const second = await gh.getPrCiStatus('alice', 'demo', 42);
    assert.equal(prCalls, 1, 'second call within 15s TTL must hit cache without upstream PR fetch');
    assert.equal(runCalls, 1, 'second call within 15s TTL must hit cache without upstream runs fetch');
    assert.deepEqual(second, first);

    const refreshed = await gh.getPrCiStatus('alice', 'demo', 42, { bypassCache: true });
    assert.equal(prCalls, 2, 'bypassCache: true must bypass the 15s CI cache');
    assert.equal(refreshed.head_sha, 'deadbeef');
  } finally {
    await closeServer(mockGh);
  }
});
