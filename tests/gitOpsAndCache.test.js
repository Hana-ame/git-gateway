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

