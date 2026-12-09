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


test('v13-lock-content-lock: ContentStore._mutate uses .content.lock and recovers stale lock files', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgw-lock-'));
  try {
    const { ContentStore } = require('../src/store');
    const store = new ContentStore(dir);
    const lockPath = path.join(dir, '.content.lock');
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000 }));
    const oldDate = new Date(Date.now() - 60000);
    fs.utimesSync(lockPath, oldDate, oldDate);

    const updated = store.setGlobalPrompt('Stale lock recovery prompt');
    assert.equal(updated.content, 'Stale lock recovery prompt');
    assert.equal(store.getGlobalPrompt().content, 'Stale lock recovery prompt');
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

test('v340-f14-async-lock: concurrent async writes serialize without blocking event loop and preserve all updates', async () => {
  const { ContentStore } = require('../src/store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-gw-async-lock-'));
  try {
    const s1 = new ContentStore(tmpDir);
    const s2 = new ContentStore(tmpDir);
    const lockPath = path.join(tmpDir, '.content.lock');
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, `${process.pid}:${Date.now()}:holder\n`, 'utf-8');
    let timerFiredWhileWaiting = false;
    setTimeout(() => { timerFiredWhileWaiting = true; }, 10);
    setTimeout(() => {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }, 35);

    await Promise.all([
      s1.setGlobalPromptAsync('async-global-v1'),
      s2.setRepoPromptAsync('alice', 'repo-1', 'async-repo-1'),
      s1.setTodoAsync('alice', 'repo-2', '- async todo'),
    ]);

    assert.equal(timerFiredWhileWaiting, true, 'event loop must stay responsive while awaiting .content.lock');
    const verifier = new ContentStore(tmpDir);
    assert.equal(verifier.getGlobalPrompt().content, 'async-global-v1');
    assert.equal(verifier.getRepoPrompt('alice', 'repo-1').content, 'async-repo-1');
    assert.equal(verifier.getTodo('alice', 'repo-2').content, '- async todo');
    assert.equal(fs.existsSync(lockPath), false, 'lock file must be cleaned up');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v340-f14-inode-guard: release never deletes a newer holder lock and dead-PID stale lock is atomically reclaimed', async () => {
  const { ContentStore } = require('../src/store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-gw-lock-inode-'));
  try {
    const store = new ContentStore(tmpDir);
    const lockPath = path.join(tmpDir, '.content.lock');

    // Dead PID lock older than 500ms is reclaimed atomically without waiting 15s
    fs.writeFileSync(lockPath, '999999:1000:deadtoken\n', 'utf-8');
    const past = new Date(Date.now() - 2000);
    fs.utimesSync(lockPath, past, past);
    const res = await store.setGlobalPromptAsync('reclaimed-dead-pid');
    assert.equal(res.content, 'reclaimed-dead-pid');
    assert.equal(fs.existsSync(lockPath), false);

    // _releaseFileLock with mismatched inode must NOT delete a newer lock file
    const fdNew = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fdNew, `${process.pid}:${Date.now()}:new\n`, 'utf-8');
    const newIno = fs.fstatSync(fdNew).ino;
    store._releaseFileLock(lockPath, -1, newIno + 99999);
    assert.equal(fs.existsSync(lockPath), true, 'mismatched inode must not unlink newer lock');
    store._releaseFileLock(lockPath, fdNew, newIno);
    assert.equal(fs.existsSync(lockPath), false, 'matching inode must unlink own lock');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('v340-admin-csp-nonce: Admin UI emits per-request cryptographic CSP nonce and no unsafe-inline in script-src', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-gw-csp-'));
  const settings = new Settings({
    GITHUB_TOKEN: 'ghp_test',
    GITGW_ADMIN_TOKEN: 'admin-secret-nonce-12345',
    GITGW_CONTENT_DIR: dataDir,
    GITGW_ALLOWED_REPOS: 'alice/demo',
  });
  const server = createGatewayServer(settings);
  const url = await listenServer(server);
  try {
    const r1 = await fetch(`${url}/admin/`, { headers: { Accept: 'text/html' } });
    const r2 = await fetch(`${url}/admin/`, { headers: { Accept: 'text/html' } });
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const csp1 = r1.headers.get('content-security-policy') || '';
    const csp2 = r2.headers.get('content-security-policy') || '';
    const m1 = csp1.match(/script-src 'self' 'nonce-([^']+)'/);
    const m2 = csp2.match(/script-src 'self' 'nonce-([^']+)'/);
    assert.ok(m1 && m1[1].length >= 16, `expected script-src nonce in CSP, got: ${csp1}`);
    assert.ok(m2 && m2[1].length >= 16, `expected script-src nonce in second CSP, got: ${csp2}`);
    assert.notEqual(m1[1], m2[1], 'CSP nonce must be freshly generated per request');
    assert.equal(/script-src[^;]*'unsafe-inline'/.test(csp1), false, 'script-src must not allow unsafe-inline');
    const html1 = await r1.text();
    assert.ok(html1.includes(`<script nonce="${m1[1]}">`), 'HTML script tag must carry matching CSP nonce');
  } finally {
    await closeServer(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('v349-per-repo-shard-isolation: repo prompts/TODOs persist to isolated per-repo shards without touching global .content.lock', async () => {
  const { ContentStore } = require('../src/store');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggw-shard-test-'));
  try {
    // Seed a legacy content.json to prove backward-compatible read fallback
    fs.writeFileSync(
      path.join(tmpDir, 'content.json'),
      JSON.stringify({
        version: 1,
        global_prompt: { content: 'legacy-global', updated_at: '2026-01-01T00:00:00Z', is_default: false },
        repo_prompts: { 'org/legacy': { content: 'legacy-repo-prompt', updated_at: '2026-01-01T00:00:00Z', is_default: false, scope: 'repo' } },
        repo_todos: {},
      }),
      'utf-8'
    );

    const store = new ContentStore(tmpDir);
    assert.equal(store.getRepoPrompt('org', 'legacy').content, 'legacy-repo-prompt');

    // Concurrent writes to two independent repos persist into distinct shard files under repos/
    await Promise.all([
      store.setRepoPromptAsync('org', 'repo-a', 'prompt-a'),
      store.setTodoAsync('org', 'repo-b', 'todo-b'),
    ]);

    const shardA = path.join(tmpDir, 'repos', `${encodeURIComponent('org/repo-a')}.json`);
    const shardB = path.join(tmpDir, 'repos', `${encodeURIComponent('org/repo-b')}.json`);
    assert.equal(fs.existsSync(shardA), true, 'expected isolated shard for org/repo-a');
    assert.equal(fs.existsSync(shardB), true, 'expected isolated shard for org/repo-b');

    const store2 = new ContentStore(tmpDir);
    assert.equal(store2.getRepoPrompt('org', 'repo-a').content, 'prompt-a');
    assert.equal(store2.getTodo('org', 'repo-b').content, 'todo-b');
    assert.equal(store2.getRepoPrompt('org', 'legacy').content, 'legacy-repo-prompt');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('gitOps _ensureBareRepo awaits in-flight eviction of the same bare cache dir (TOCTOU lock)', async () => {
  const { GitPatchEngine } = require('../src/gitOps');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggw-evict-race-'));
  try {
    const ops = new GitPatchEngine({
      tempDir: tmpDir,
      maxCachedRepos: 1,
      githubWebBase: 'https://github.com',
      resolveGithubToken: () => '',
    });
    const bareDir = ops._bareCachePath('owner', 'repo');
    let releaseEvict;
    const evictGate = new Promise((resolve) => { releaseEvict = resolve; });
    ops._evictingCacheDirs.set(bareDir, evictGate);

    let cloneStarted = false;
    ops._runGit = async () => {
      cloneStarted = true;
      return { code: 1, output: 'mock-stop' };
    };

    const ensurePromise = ops._ensureBareRepo('owner', 'repo').catch(() => {});
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(cloneStarted, false, '_ensureBareRepo must wait until in-flight eviction completes');
    releaseEvict();
    await ensurePromise;
    assert.equal(cloneStarted, true, '_ensureBareRepo should proceed after eviction settles');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
