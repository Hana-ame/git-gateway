// src/gitOps.js — Persistent bare-cache + ephemeral worktree Git patch-application engine with double-layer CI poisoning protection
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile, execFileSync } = require('child_process');
const { COMMIT_SHA_RE, buildAgentBranch, validateBranchName, validateNickname } = require('./models');

const DIFF_GIT_RE = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/;
const PLUS_FILE_RE = /^\+\+\+ (?:"?(?:b\/)?(.+?)"?)$/;
const MINUS_FILE_RE = /^--- (?:"?(?:a\/)?(.+?)"?)$/;
const RENAME_RE = /^(?:rename|copy) (?:from|to) (?:"?(.+?)"?)$/;
const MODE_LINE_RE = /^(?:new file mode|deleted file mode|old mode|new mode)\s+(\d{6})\s*$/;
const INDEX_MODE_RE = /^index\s+[0-9a-fA-F]+\.\.[0-9a-fA-F]+\s+(\d{6})\s*$/;
const SUBPROJECT_RE = /^[+-]Subproject commit [0-9a-fA-F]{7,40}\s*$/;
const BASE_COMMIT_TRAILER_RE = /^base-commit:\s*([0-9a-fA-F]{7,40})\s*$/m;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g;

class PatchValidationError extends Error {
  constructor(statusCode, error, detail = '') {
    super(detail || error);
    this.statusCode = statusCode;
    this.error = error;
    this.detail = detail;
  }
}

function decodeGitCQuoted(raw) {
  let s = String(raw || '').trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    s = s.slice(1, -1);
  }
  const simple = {
    a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '\\': 0x5c, '"': 0x22,
  };
  const bytes = [];
  for (let i = 0; i < s.length; ) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) {
      const nxt = s[i + 1];
      if (Object.prototype.hasOwnProperty.call(simple, nxt)) {
        bytes.push(simple[nxt]);
        i += 2;
        continue;
      }
      if (nxt >= '0' && nxt <= '7') {
        let oct = nxt;
        let j = i + 2;
        while (j < s.length && oct.length < 3 && s[j] >= '0' && s[j] <= '7') {
          oct += s[j];
          j++;
        }
        bytes.push(Number.parseInt(oct, 8) & 0xff);
        i = j;
        continue;
      }
    }
    const encoded = Buffer.from(ch, 'utf-8');
    for (const b of encoded) bytes.push(b);
    i++;
  }
  return Buffer.from(bytes).toString('utf-8');
}

function stripAbPrefix(raw) {
  const decoded = decodeGitCQuoted(raw);
  if (decoded.startsWith('a/') || decoded.startsWith('b/')) return decoded.slice(2);
  return decoded;
}

function extractTouchedPaths(patchText) {
  const paths = new Set();
  for (const line of String(patchText || '').split(/\r?\n/)) {
    let m = DIFF_GIT_RE.exec(line);
    if (m) {
      paths.add(stripAbPrefix(m[1]));
      paths.add(stripAbPrefix(m[2]));
      continue;
    }
    m = PLUS_FILE_RE.exec(line);
    if (m) {
      const raw = m[1].split('\t')[0];
      if (raw !== '/dev/null') paths.add(stripAbPrefix(raw));
      continue;
    }
    m = MINUS_FILE_RE.exec(line);
    if (m) {
      const raw = m[1].split('\t')[0];
      if (raw !== '/dev/null') paths.add(stripAbPrefix(raw));
      continue;
    }
    m = RENAME_RE.exec(line);
    if (m) paths.add(decodeGitCQuoted(m[1]));
  }
  return Array.from(paths).sort();
}

function extractSpecialModes(patchText) {
  const symlinkPaths = new Set();
  const gitlinkPaths = new Set();
  let currentPath = null;
  for (const line of String(patchText || '').split(/\r?\n/)) {
    const diffMatch = DIFF_GIT_RE.exec(line);
    if (diffMatch) {
      currentPath = stripAbPrefix(diffMatch[2]);
      continue;
    }
    const modeMatch = MODE_LINE_RE.exec(line) || INDEX_MODE_RE.exec(line);
    if (modeMatch) {
      const mode = modeMatch[1];
      if (mode === '120000') symlinkPaths.add(currentPath || '(unknown)');
      if (mode === '160000') gitlinkPaths.add(currentPath || '(unknown)');
      continue;
    }
    if (SUBPROJECT_RE.test(line)) {
      gitlinkPaths.add(currentPath || '(unknown)');
    }
  }
  return {
    symlinkPaths: Array.from(symlinkPaths).sort(),
    gitlinkPaths: Array.from(gitlinkPaths).sort(),
  };
}

function detectBaseCommit(patchText) {
  const m = BASE_COMMIT_TRAILER_RE.exec(String(patchText || ''));
  return m && COMMIT_SHA_RE.test(m[1]) ? m[1] : null;
}

function sanitizeGitError(raw, currentToken = '') {
  const tok = String(currentToken || '').trim();
  const basicTok = tok ? Buffer.from(`x-access-token:${tok}`, 'utf-8').toString('base64') : '';
  const lines = String(raw || '')
    .split(/\r?\n/)
    .map((line) => {
      let s = line
        .replace(/Authorization:\s*\S+\s*\S*/gi, 'Authorization: [REDACTED]')
        .replace(GITHUB_TOKEN_RE, '[REDACTED_TOKEN]')
        .replace(/(\/tmp|\/var\/tmp|[A-Za-z]:\\[^\s'" ]*Temp)[^\s'" ]*/gi, '<temp>');
      if (tok) s = s.split(tok).join('[REDACTED_TOKEN]');
      if (basicTok) s = s.split(basicTok).join('[REDACTED_TOKEN]');
      return s;
    });
  const text = lines.join('\n').trim();
  return text ? text.slice(0, 600) : 'git operation failed';
}

class GitPatchEngine {
  constructor(settings) {
    this.settings = settings;
    this.workDir = path.join(settings.tempDir, 'work');
    this.cacheDir = path.resolve(settings.cacheDir || path.join(settings.tempDir, 'bare-cache'));
    fs.mkdirSync(this.workDir, { recursive: true });
    fs.mkdirSync(this.cacheDir, { recursive: true });
    this._repoChains = new Map();
    this._activePatches = 0;
    this._patchWaitQueue = [];
    this.maxConcurrentPatches = Math.max(1, Number(settings.maxConcurrentPatches || process.env.GITGW_MAX_CONCURRENT_PATCHES || 4));
    this.maxQueuedPatches = Math.max(0, Number(settings.maxQueuedPatches || process.env.GITGW_MAX_QUEUED_PATCHES || 16));
    this._activeCacheDirs = new Map();
    this._evictingCacheDirs = new Map();
    this._cleanupStaleWorkDirs();
  }

  _cleanupStaleWorkDirs() {
    try {
      for (const entry of fs.readdirSync(this.workDir)) {
        if (entry.startsWith('ggw-req-') || entry.startsWith('ggw-wt-')) {
          fs.rmSync(path.join(this.workDir, entry), { recursive: true, force: true });
        }
      }
    } catch {
      // ignore cleanup errors on startup
    }

    try {
      const entries = fs.readdirSync(this.cacheDir, { withFileTypes: true });
      const pruneTimeout = Math.min((this.settings.gitTimeoutSeconds || 120) * 1000, 10000);
      for (const entry of entries) {
        if (!entry.isDirectory() || !entry.name.endsWith('.git')) continue;
        const bareDir = path.join(this.cacheDir, entry.name);
        if (!fs.existsSync(path.join(bareDir, 'HEAD'))) continue;
        try {
          execFileSync('git', ['worktree', 'prune'], {
            cwd: bareDir,
            env: this._gitEnv({ withAuth: false }),
            timeout: pruneTimeout,
            stdio: 'ignore',
          });
        } catch {
          // ignore individual prune errors on startup
        }
      }
    } catch {
      // ignore cache dir scan errors on startup
    }
  }

  _sanitizeError(raw) {
    return sanitizeGitError(raw, this.settings.resolveGithubToken());
  }

  _acquireGlobalSlot() {
    if (this._activePatches < this.maxConcurrentPatches) {
      this._activePatches += 1;
      return Promise.resolve();
    }
    if (this._patchWaitQueue.length >= this.maxQueuedPatches) {
      return Promise.reject(
        new PatchValidationError(429, 'patch engine busy', `too many concurrent patch jobs (limit ${this.maxConcurrentPatches}, queue ${this.maxQueuedPatches})`)
      );
    }
    return new Promise((resolve) => {
      this._patchWaitQueue.push(resolve);
    });
  }

  _releaseGlobalSlot() {
    if (this._patchWaitQueue.length > 0) {
      const nextResolve = this._patchWaitQueue.shift();
      nextResolve();
      return;
    }
    this._activePatches = Math.max(0, this._activePatches - 1);
  }

  _withRepoLock(owner, repo, fn) {
    const key = `${owner}/${repo}`.toLowerCase();
    const prev = this._repoChains.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      await this._acquireGlobalSlot();
      try {
        return await fn();
      } finally {
        this._releaseGlobalSlot();
      }
    });
    this._repoChains.set(key, next);
    next.finally(() => {
      if (this._repoChains.get(key) === next) this._repoChains.delete(key);
    }).catch(() => {});
    return next;
  }

  _acquireCacheDir(bareDir) {
    const resolved = path.resolve(bareDir);
    this._activeCacheDirs.set(resolved, (this._activeCacheDirs.get(resolved) || 0) + 1);
    return resolved;
  }

  _releaseCacheDir(bareDir) {
    const resolved = path.resolve(bareDir);
    const cur = this._activeCacheDirs.get(resolved) || 0;
    if (cur <= 1) {
      this._activeCacheDirs.delete(resolved);
    } else {
      this._activeCacheDirs.set(resolved, cur - 1);
    }
  }

  _bareCachePath(owner, repo) {
    const normalizedKey = `${String(owner).toLowerCase()}/${String(repo).toLowerCase()}`;
    const hash = crypto.createHash('sha256').update(normalizedKey, 'utf-8').digest('hex').slice(0, 8);
    const safeOwner = String(owner).toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    const safeRepo = String(repo).toLowerCase().replace(/[^a-z0-9._-]/g, '_');
    const cacheRoot = path.resolve(this.cacheDir);
    const target = path.resolve(cacheRoot, `${safeOwner}__${safeRepo}__${hash}.git`);
    const rel = path.relative(cacheRoot, target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new PatchValidationError(400, 'invalid repository cache path', 'resolved cache path escapes cache directory');
    }
    return target;
  }

  _isTransientOrAuthFetchError(fetchRes) {
    if (!fetchRes) return false;
    if (fetchRes.code === -1) return true;
    const out = String(fetchRes.output || '').toLowerCase();
    if (
      /(?:not a git repository|corrupt|bad object|loose object|bad config|missing object|unable to read (?:sha1|tree)|invalid object|packfile.*(?:corrupt|invalid)|broken link)/.test(out)
      && !out.includes('does not appear to be a git repository')
    ) {
      return false;
    }
    return /(?:could not resolve host|failed to connect|connection (?:timed out|refused|reset|closed)|network is unreachable|unable to access|the requested url returned error|authentication failed|could not read username|invalid username or password|permission denied|repository not found|does not appear to be a git repository|could not read from remote repository|rate limit|too many requests|timed out|ssl|tls|gnutls|rpc failed|early eof|unexpected disconnect|transfer closed|http\/?\d?\s*(?:401|403|404|429|500|502|503|504))/.test(out);
  }

  async _evictOldBareCaches() {
    const maxRepos = Math.max(1, Number(this.settings.maxCachedRepos) || 50);
    let entries;
    try {
      entries = await fsp.readdir(this.cacheDir, { withFileTypes: true });
    } catch {
      return;
    }
    const bareDirs = entries.filter((e) => e.isDirectory() && e.name.endsWith('.git'));
    if (bareDirs.length <= maxRepos) return;

    const stats = [];
    for (const d of bareDirs) {
      const full = path.resolve(this.cacheDir, d.name);
      if ((this._activeCacheDirs.get(full) || 0) > 0) continue;
      const stampPath = path.join(full, '.ggw-last-used');
      let mtimeMs = 0;
      try {
        mtimeMs = (await fsp.stat(stampPath)).mtimeMs;
      } catch {
        try {
          mtimeMs = (await fsp.stat(full)).mtimeMs;
        } catch {
          mtimeMs = 0;
        }
      }
      stats.push({ full, mtimeMs });
    }

    const excess = bareDirs.length - maxRepos;
    if (excess <= 0 || stats.length === 0) return;
    stats.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = stats.slice(0, Math.min(excess, stats.length));
    for (const item of toRemove) {
      if ((this._activeCacheDirs.get(item.full) || 0) > 0) continue;
      if (this._evictingCacheDirs.has(item.full)) continue;
      const evictPromise = fsp.rm(item.full, { recursive: true, force: true }).catch(() => {});
      this._evictingCacheDirs.set(item.full, evictPromise);
      try {
        await evictPromise;
      } finally {
        if (this._evictingCacheDirs.get(item.full) === evictPromise) {
          this._evictingCacheDirs.delete(item.full);
        }
      }
    }
  }

  async _ensureBareRepo(owner, repo) {
    const bareDir = this._bareCachePath(owner, repo);
    const pendingEvict = this._evictingCacheDirs.get(bareDir);
    if (pendingEvict) {
      await pendingEvict;
    }
    const remoteUrl = this._remoteUrl(owner, repo);
    const headFile = path.join(bareDir, 'HEAD');

    if (fs.existsSync(headFile)) {
      await this._runGit(['remote', 'set-url', 'origin', remoteUrl], { cwd: bareDir });
      const fetchRes = await this._runGit(
        ['fetch', '--prune', 'origin', '+refs/heads/*:refs/heads/*'],
        { cwd: bareDir, withAuth: true }
      );
      if (fetchRes.code === 0) {
        await fsp.writeFile(path.join(bareDir, '.ggw-last-used'), String(Date.now()), 'utf-8').catch(() => {});
        await this._evictOldBareCaches();
        return bareDir;
      }
      if (this._isTransientOrAuthFetchError(fetchRes)) {
        throw new PatchValidationError(502, 'upstream fetch failed', this._sanitizeError(fetchRes.output));
      }
      await fsp.rm(bareDir, { recursive: true, force: true }).catch(() => {});
    }

    const cloneRes = await this._runGit(['clone', '--bare', '--', remoteUrl, bareDir], { withAuth: true });
    if (cloneRes.code !== 0) {
      await fsp.rm(bareDir, { recursive: true, force: true }).catch(() => {});
      throw new PatchValidationError(502, 'upstream clone failed', this._sanitizeError(cloneRes.output));
    }
    await fsp.writeFile(path.join(bareDir, '.ggw-last-used'), String(Date.now()), 'utf-8').catch(() => {});
    await this._evictOldBareCaches();
    return bareDir;
  }

  _remoteUrl(owner, repo) {
    return `${this.settings.githubWebBase}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`;
  }

  _gitEnv({ withAuth = false, extraEnv = null } = {}) {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: 'echo' };
    let count = Number.parseInt(env.GIT_CONFIG_COUNT || '0', 10) || 0;
    const addConfig = (key, value) => {
      env[`GIT_CONFIG_KEY_${count}`] = key;
      env[`GIT_CONFIG_VALUE_${count}`] = value;
      count += 1;
    };

    // Hardening against untrusted repo hooks, fsmonitor, ext protocol, and symlinks
    addConfig('core.hooksPath', '/dev/null');
    addConfig('core.fsmonitor', 'false');
    addConfig('protocol.ext.allow', 'never');
    addConfig('core.symlinks', 'false');

    if (withAuth) {
      const tok = this.settings.resolveGithubToken();
      if (tok) {
        const encoded = Buffer.from(`x-access-token:${tok}`, 'utf-8').toString('base64');
        addConfig(`http.${this.settings.githubWebBase}/.extraHeader`, `Authorization: Basic ${encoded}`);
      }
    }
    env.GIT_CONFIG_COUNT = String(count);

    if (extraEnv) Object.assign(env, extraEnv);
    return env;
  }

  _runGit(args, { cwd = undefined, withAuth = false, extraEnv = null, binary = false } = {}) {
    return new Promise((resolve) => {
      execFile(
        'git',
        args,
        {
          cwd,
          env: this._gitEnv({ withAuth, extraEnv }),
          timeout: this.settings.gitTimeoutSeconds * 1000,
          maxBuffer: 20 * 1024 * 1024,
          encoding: binary ? 'buffer' : 'utf-8',
        },
        (err, stdout, stderr) => {
          const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
          if (binary) {
            resolve({
              code,
              stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout || ''),
              stderr: Buffer.isBuffer(stderr) ? stderr : Buffer.from(stderr || ''),
            });
          } else {
            resolve({ code, output: String(stdout || '') + String(stderr || '') });
          }
        }
      );
    });
  }

  async _refSha(repoDir, ref) {
    const { code, output } = await this._runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      cwd: repoDir,
    });
    return code === 0 && output.trim() ? output.trim() : null;
  }

  async _resolveBaseBranch(bareDir, owner, repo, requestedBranch, { allowFallback = false } = {}) {
    const tryBranch = async (branchName) => {
      if (!branchName) return null;
      const sha =
        (await this._refSha(bareDir, `refs/heads/${branchName}`)) ||
        (await this._refSha(bareDir, `refs/remotes/origin/${branchName}`));
      return sha ? { branch: branchName, sha } : null;
    };

    const direct = await tryBranch(requestedBranch);
    if (direct) return direct;

    if (allowFallback) {
      // 1. Inspect bare repo HEAD symbolic ref (remote default branch)
      const headSym = await this._runGit(['symbolic-ref', '--short', 'HEAD'], { cwd: bareDir });
      if (headSym.code === 0) {
        const headBranch = headSym.output.trim().replace(/^refs\/heads\//, '');
        if (headBranch && headBranch !== requestedBranch) {
          const hit = await tryBranch(headBranch);
          if (hit) return hit;
        }
      }

      // 2. Fallback to common default branch names
      for (const cand of ['main', 'master']) {
        if (cand === requestedBranch) continue;
        const hit = await tryBranch(cand);
        if (hit) return hit;
      }

      // 3. Last resort: first available local head in bare repo
      const headsRes = await this._runGit(['for-each-ref', '--format=%(refname:short)', 'refs/heads'], { cwd: bareDir });
      if (headsRes.code === 0) {
        const firstHead = headsRes.output.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
        if (firstHead) {
          const hit = await tryBranch(firstHead);
          if (hit) return hit;
        }
      }
    }

    throw new PatchValidationError(400, 'base_branch not found', `branch '${requestedBranch}' does not exist on ${owner}/${repo}`);
  }

  async _tryApply(workdir, patchFile, useThreeWay = false) {
    const args = ['apply', '--whitespace=nowarn'];
    if (useThreeWay) {
      const applied = await this._runGit([...args, '--3way', '--', patchFile], { cwd: workdir });
      return { ok: applied.code === 0, err: applied.output.trim() };
    }
    const check = await this._runGit([...args, '--check', '--', patchFile], { cwd: workdir });
    if (check.code !== 0) return { ok: false, err: check.output.trim() };
    const applied = await this._runGit([...args, '--', patchFile], { cwd: workdir });
    return { ok: applied.code === 0, err: applied.output.trim() };
  }

  async _verifyTreeSecurity(workdir, baseTreeRef, newTree) {
    const { code, stdout } = await this._runGit(
      ['diff-tree', '-r', '--raw', '-z', '--no-renames', baseTreeRef, newTree, '--'],
      { cwd: workdir, binary: true }
    );
    if (code !== 0) {
      throw new PatchValidationError(500, 'security verification failed', 'unable to inspect resulting tree');
    }

    // Split Buffer by NUL byte 0x00
    const tokens = [];
    let start = 0;
    for (let i = 0; i < stdout.length; i++) {
      if (stdout[i] === 0) {
        tokens.push(stdout.subarray(start, i));
        start = i + 1;
      }
    }
    if (start < stdout.length) tokens.push(stdout.subarray(start));

    const blockedHits = new Set();
    const symlinkHits = new Set();
    const gitlinkHits = new Set();
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const meta = tokens[i];
      const pathBuf = tokens[i + 1];
      if (!meta || meta.length === 0) continue;
      const pathStr = pathBuf.toString('utf-8');
      if (this.settings.isPatchPathBlocked(pathStr)) blockedHits.add(pathStr);

      const parts = meta.toString('ascii').replace(/^:/, '').split(/\s+/);
      if (parts.length >= 2) {
        if (!this.settings.allowSymlinkPatches && (parts[0] === '120000' || parts[1] === '120000')) {
          symlinkHits.add(pathStr);
        }
        if (parts[0] === '160000' || parts[1] === '160000') {
          gitlinkHits.add(pathStr);
        }
      }
    }

    if (blockedHits.size > 0) {
      throw new PatchValidationError(
        403,
        'patch modifies protected paths',
        `blocked paths: ${Array.from(blockedHits).sort().join(', ')}`
      );
    }
    if (symlinkHits.size > 0) {
      throw new PatchValidationError(
        403,
        'symlink modifications are blocked for security',
        `symlink paths: ${Array.from(symlinkHits).sort().join(', ')}`
      );
    }
    if (gitlinkHits.size > 0) {
      throw new PatchValidationError(
        403,
        'gitlink (submodule) modifications are blocked for security',
        `gitlink paths: ${Array.from(gitlinkHits).sort().join(', ')}`
      );
    }
  }

  async applyAndPush(owner, repo, { nickname, baseBranch, baseBranchExplicit = false, baseCommit, message, patchText, patchMode = 'auto' }) {
    const t0 = Date.now();

    // 1. Fast-fail pre-apply security check (paths, symlinks, gitlinks)
    const touched = extractTouchedPaths(patchText);
    const preBlocked = touched.filter((p) => this.settings.isPatchPathBlocked(p));
    if (preBlocked.length > 0) {
      throw new PatchValidationError(403, 'patch modifies protected paths', `blocked paths: ${preBlocked.join(', ')}`);
    }
    const { symlinkPaths, gitlinkPaths } = extractSpecialModes(patchText);
    if (!this.settings.allowSymlinkPatches && symlinkPaths.length > 0) {
      throw new PatchValidationError(
        403,
        'symlink modifications are blocked for security',
        `symlink paths: ${symlinkPaths.join(', ')}`
      );
    }
    if (gitlinkPaths.length > 0) {
      throw new PatchValidationError(
        403,
        'gitlink (submodule) modifications are blocked for security',
        `gitlink paths: ${gitlinkPaths.join(', ')}`
      );
    }

    const validNick = validateNickname(nickname);
    const requestedBranch = baseBranch !== undefined && baseBranch !== null && String(baseBranch).trim() !== ''
      ? validateBranchName(baseBranch)
      : validateBranchName(this.settings.defaultBaseBranch || 'main');
    const allowBranchFallback = !baseBranchExplicit;
    const detectedBase = baseCommit || detectBaseCommit(patchText);

    return this._withRepoLock(owner, repo, async () => {
      await fsp.mkdir(this.workDir, { recursive: true });
      await fsp.mkdir(this.cacheDir, { recursive: true });
      const expectedBareDir = this._bareCachePath(owner, repo);
      this._acquireCacheDir(expectedBareDir);
      let bareDir = null;
      let tmpRoot = null;
      let workdir = null;

      try {
        bareDir = await this._ensureBareRepo(owner, repo);
        tmpRoot = await fsp.mkdtemp(path.join(this.workDir, 'ggw-wt-'));
        workdir = path.join(tmpRoot, 'wt');
        const patchFile = path.join(tmpRoot, 'submit.patch');

        const resolvedBaseInfo = await this._resolveBaseBranch(bareDir, owner, repo, requestedBranch, {
          allowFallback: allowBranchFallback,
        });
        const effectiveBaseBranch = resolvedBaseInfo.branch;
        const baseBranchSha = resolvedBaseInfo.sha;
        const targetBranch = buildAgentBranch(validNick, effectiveBaseBranch);

        const existingTargetSha =
          (await this._refSha(bareDir, `refs/heads/${targetBranch}`)) ||
          (await this._refSha(bareDir, `refs/remotes/origin/${targetBranch}`));

        let resolvedBaseSha = baseBranchSha;
        if (detectedBase) {
          const cand = await this._refSha(bareDir, detectedBase);
          if (cand) resolvedBaseSha = cand;
        }

        let normalized = String(patchText || '').replace(/\r\n/g, '\n');
        if (normalized && !normalized.endsWith('\n')) normalized += '\n';
        await fsp.writeFile(patchFile, normalized, 'utf-8');

        const startSha = patchMode === 'cumulative' ? resolvedBaseSha : (existingTargetSha || resolvedBaseSha);
        const wtRes = await this._runGit(['worktree', 'add', '--detach', '--', workdir, startSha], { cwd: bareDir });
        if (wtRes.code !== 0) {
          throw new PatchValidationError(500, 'failed to create worktree', this._sanitizeError(wtRes.output));
        }

        let appliedOnExisting = false;
        if (existingTargetSha && patchMode !== 'cumulative') {
          let r = await this._tryApply(workdir, patchFile, false);
          if (r.ok) {
            appliedOnExisting = true;
          } else {
            await this._runGit(['reset', '--hard', existingTargetSha], { cwd: workdir });
            await this._runGit(['clean', '-fdq'], { cwd: workdir });
            r = await this._tryApply(workdir, patchFile, true);
            if (r.ok) {
              appliedOnExisting = true;
            } else if (patchMode === 'incremental') {
              throw new PatchValidationError(400, 'incremental patch does not apply cleanly on existing branch', this._sanitizeError(r.err));
            } else {
              await this._runGit(['reset', '--hard', resolvedBaseSha], { cwd: workdir });
              await this._runGit(['clean', '-fdq'], { cwd: workdir });
              r = await this._tryApply(workdir, patchFile, false);
              if (!r.ok) {
                await this._runGit(['reset', '--hard', resolvedBaseSha], { cwd: workdir });
                await this._runGit(['clean', '-fdq'], { cwd: workdir });
                r = await this._tryApply(workdir, patchFile, true);
              }
              if (!r.ok) {
                throw new PatchValidationError(400, 'patch does not apply cleanly', this._sanitizeError(r.err));
              }
            }
          }
        } else {
          let r = await this._tryApply(workdir, patchFile, false);
          if (!r.ok) {
            await this._runGit(['reset', '--hard', resolvedBaseSha], { cwd: workdir });
            await this._runGit(['clean', '-fdq'], { cwd: workdir });
            r = await this._tryApply(workdir, patchFile, true);
          }
          if (!r.ok) {
            throw new PatchValidationError(400, 'patch does not apply cleanly', this._sanitizeError(r.err));
          }
        }

        const addRes = await this._runGit(['add', '-A'], { cwd: workdir });
        if (addRes.code !== 0) {
          throw new PatchValidationError(500, 'git add failed', this._sanitizeError(addRes.output));
        }
        const treeRes = await this._runGit(['write-tree'], { cwd: workdir });
        if (treeRes.code !== 0) {
          throw new PatchValidationError(500, 'git write-tree failed', this._sanitizeError(treeRes.output));
        }
        const newTree = treeRes.output.trim();
        const parentSha = existingTargetSha || resolvedBaseSha;

        // 2. Authoritative post-apply security verification against BOTH parent and base_branch
        await this._verifyTreeSecurity(workdir, parentSha, newTree);
        if (parentSha !== baseBranchSha) {
          await this._verifyTreeSecurity(workdir, baseBranchSha, newTree);
        }

        const parentTreeRes = await this._runGit(['rev-parse', `${parentSha}^{tree}`], { cwd: workdir });
        if (parentTreeRes.code === 0 && parentTreeRes.output.trim() === newTree) {
          return {
            status: 'noop',
            target_branch: targetBranch,
            base_branch: effectiveBaseBranch,
            base_commit: resolvedBaseSha,
            commit_sha: parentSha,
            commit_short: parentSha.slice(0, 7),
            elapsed_ms: Date.now() - t0,
          };
        }

        let commitMsg = `${message.trim()}\n\nSubmitted-by: ${validNick}\nBase-branch: ${effectiveBaseBranch}\nBase-commit: ${resolvedBaseSha}\n`;
        if (existingTargetSha && !appliedOnExisting) {
          commitMsg += 'Patch-mode: cumulative-snapshot\n';
        }
        const authorName = `${validNick} (agent)`;
        const authorEmail = `${validNick}@agents.local`;

        const commitRes = await this._runGit(['commit-tree', newTree, '-p', parentSha, '-m', commitMsg], {
          cwd: workdir,
          extraEnv: {
            GIT_AUTHOR_NAME: authorName,
            GIT_AUTHOR_EMAIL: authorEmail,
            GIT_COMMITTER_NAME: authorName,
            GIT_COMMITTER_EMAIL: authorEmail,
          },
        });
        if (commitRes.code !== 0) {
          throw new PatchValidationError(500, 'git commit-tree failed', this._sanitizeError(commitRes.output));
        }
        const newSha = commitRes.output.trim();

        const pushRes = await this._runGit(['push', '--', 'origin', `${newSha}:refs/heads/${targetBranch}`], {
          cwd: bareDir,
          withAuth: true,
        });
        if (pushRes.code !== 0) {
          throw new PatchValidationError(502, 'push to upstream failed', this._sanitizeError(pushRes.output));
        }

        return {
          status: 'pushed',
          target_branch: targetBranch,
          base_branch: effectiveBaseBranch,
          base_commit: resolvedBaseSha,
          commit_sha: newSha,
          commit_short: newSha.slice(0, 7),
          elapsed_ms: Date.now() - t0,
        };
      } finally {
        if (bareDir && workdir) {
          await this._runGit(['worktree', 'remove', '--force', '--', workdir], { cwd: bareDir }).catch(() => {});
          await this._runGit(['worktree', 'prune'], { cwd: bareDir }).catch(() => {});
        }
        if (tmpRoot) {
          await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
        }
        this._releaseCacheDir(expectedBareDir);
      }
    });
  }
}

module.exports = {
  GitPatchEngine,
  PatchValidationError,
  decodeGitCQuoted,
  extractTouchedPaths,
  extractSpecialModes,
  detectBaseCommit,
  sanitizeGitError,
};
