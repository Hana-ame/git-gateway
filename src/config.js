// src/config.js — Zero-dependency configuration, gitignore-style repo rules, and token resolution
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const posix = path.posix;
const { execFileSync } = require('child_process');
const { PatchKeyStore } = require('./patchAuth');
const { auditTrustedProxies } = require('./trustedIp');

// Strict validation for GitHub owner and repo path segments:
// must start with alphanumeric, max 100 chars, only [A-Za-z0-9._-], never "." or "..".
const REPO_SEGMENT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,99})$/;

function isValidRepoSegment(seg) {
  if (typeof seg !== 'string') return false;
  if (seg === '.' || seg === '..') return false;
  return REPO_SEGMENT_RE.test(seg);
}

// Paths a patch may never touch, enforced both before applying the patch and
// again as a post-apply `git diff-tree` cross-check.
//
// Rationale: blocking `.github/workflows/**` alone only stops DIRECT workflow
// edits. CI code can also be reached INDIRECTLY, e.g. a malicious patch that:
//   - adds a submodule via `.gitmodules` (submodule code is then fetched and
//     may run in CI), or
//   - rewrites `.git/hooks/*` so a later local operation executes it, or
//   - flips `.gitattributes` to make a file run as a filter/diff driver, or
//   - points Git LFS at an attacker-controlled endpoint via `.lfsconfig`.
// These entry points are therefore blocked as well (at root and any nested path).
const DEFAULT_BLOCKED_PATHS = [
  '.github/workflows/*',
  '.github/workflows/**',
  '.github/actions/*',
  '.github/actions/**',
  // Indirect CI-execution surface (root & nested).
  '.gitmodules',
  '.gitmodules/**',
  '**/.gitmodules',
  '.git/hooks/**',
  '.git/config',
  '**/.git/**',
  '.gitattributes',
  '**/.gitattributes',
  '.lfsconfig',
  '.lfsconfig/**',
  '**/.lfsconfig',
];

function parseBoolEnv(name, defaultVal = false) {
  const raw = process.env[name];
  if (raw === undefined) return defaultVal;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function parseStrictBoolEnv(name, defaultVal = false) {
  const raw = process.env[name];
  if (raw === undefined) return defaultVal;
  return ['1', 'true'].includes(String(raw).trim().toLowerCase());
}

/**
 * Resolve the effective patch blocklist.
 *
 * Precedence: explicit `overrides.blockedPatchPaths` > env > defaults.
 * Env semantics:
 *   - `GITGW_BLOCKED_PATCH_PATHS` lists extra glob patterns.
 *   - By default those patterns are ADDED to DEFAULT_BLOCKED_PATHS, so a typo
 *     or an incomplete custom list can never silently weaken the guard.
 *   - With `GITGW_BLOCKED_PATCH_PATHS_MODE=replace` the env list replaces the
 *     defaults entirely (for deployments that deliberately need that).
 *
 * @param {object} overrides Constructor overrides.
 * @param {NodeJS.ProcessEnv} env Environment source.
 * @returns {string[]} Effective glob patterns.
 */
function resolveBlockedPatchPaths(overrides, env) {
  if (Array.isArray(overrides.blockedPatchPaths)) {
    return [...overrides.blockedPatchPaths];
  }
  const raw = String(env.GITGW_BLOCKED_PATCH_PATHS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const mode = String(env.GITGW_BLOCKED_PATCH_PATHS_MODE || 'extend').trim().toLowerCase();
  if (raw.length === 0) return [...DEFAULT_BLOCKED_PATHS];
  if (mode === 'replace') return raw;
  return [...new Set([...DEFAULT_BLOCKED_PATHS, ...raw])];
}

function parseIntEnv(name, defaultVal) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultVal;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : defaultVal;
}

/** Convert a glob/fnmatch pattern (with * ? ** [abc]) to a RegExp. `*` does NOT cross `/`. */
function globToRegExp(pattern) {
  let re = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i += 1;
      }
    } else if (ch === '?') {
      re += '[^/]';
      i += 1;
    } else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close > i + 1) {
        let cls = pattern.slice(i + 1, close);
        if (cls.startsWith('!')) cls = '^' + cls.slice(1);
        re += '[' + cls + ']';
        i = close + 1;
      } else {
        re += '\\[';
        i += 1;
      }
    } else if ('\\.^$+(){}|'.includes(ch)) {
      re += '\\' + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += '$';
  return new RegExp(re);
}

function fnmatchCase(str, pattern) {
  // Wildcard matching where `*` and `?` do NOT cross `/` (use `**` to cross `/`)
  return globToRegExp(pattern).test(str);
}

function parseRepoRuleLine(line) {
  let s = line.trim();
  if (!s || s.startsWith('#')) return null;
  let negated = false;
  if (s.startsWith('!')) {
    negated = true;
    s = s.slice(1).trim();
  }
  if (!s) return null;
  if (s.endsWith('/')) s += '*';
  s = s.replace(/^\/+/, '');
  return { pattern: s, negated, raw: line.trim() };
}

class RepoRuleMatcher {
  constructor({ rulesFile = null, inlineRules = null } = {}) {
    this.rulesFile = rulesFile ? path.resolve(rulesFile) : null;
    this._inlineRules = Array.isArray(inlineRules) ? [...inlineRules] : null;
    this._sig = null;
    this._rules = [];
    this._load();
  }

  _load() {
    if (this._inlineRules !== null) {
      this._rules = this._inlineRules.map(parseRepoRuleLine).filter(Boolean);
      return;
    }
    if (!this.rulesFile) {
      this._rules = [];
      return;
    }
    try {
      const st = fs.statSync(this.rulesFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (sig === this._sig) return;
      this._sig = sig;
      const text = fs.readFileSync(this.rulesFile, 'utf-8');
      this._rules = text.split(/\r?\n/).map(parseRepoRuleLine).filter(Boolean);
    } catch {
      this._sig = null;
      this._rules = [];
    }
  }

  getRules() {
    this._load();
    return this._rules.map((r) => r.raw);
  }

  isAllowed(owner, repo) {
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
      return false;
    }
    this._load();
    const target = `${owner}/${repo}`.toLowerCase();
    let allowed = false;
    for (const rule of this._rules) {
      const pat = rule.pattern.toLowerCase();
      if (fnmatchCase(target, pat)) {
        allowed = !rule.negated;
      }
    }
    return allowed;
  }
}

function parseRepoAliases(raw) {
  const aliases = {};
  for (const part of String(raw || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed || !trimmed.includes('=')) continue;
    const eq = trimmed.indexOf('=');
    const alias = trimmed.slice(0, eq).trim().replace(/^\/+|\/+$/g, '');
    const target = trimmed.slice(eq + 1).trim().replace(/^\/+|\/+$/g, '');
    if (alias && target) aliases[alias] = target;
  }
  return aliases;
}

function parseGhHostsToken(hostsFile, targetHost = 'github.com') {
  try {
    if (!hostsFile || !fs.existsSync(hostsFile)) return '';
    const text = fs.readFileSync(hostsFile, 'utf-8');
    let inTargetHost = false;
    let hostIndent = -1;
    for (const rawLine of text.split(/\r?\n/)) {
      if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      const trimmed = rawLine.trim();
      if (/^[A-Za-z0-9_.-]+:\s*$/.test(trimmed) && indent === 0) {
        inTargetHost = trimmed.slice(0, -1).toLowerCase() === targetHost.toLowerCase();
        hostIndent = indent;
        continue;
      }
      if (inTargetHost && indent <= hostIndent) {
        inTargetHost = false;
      }
      if (inTargetHost) {
        const m = /^oauth_token:\s*(.+)$/.exec(trimmed);
        if (m) {
          return m[1].replace(/^['"]|['"]$/g, '').trim();
        }
      }
    }
  } catch {
    // ignore missing or unreadable gh hosts.yml
  }
  return '';
}

function defaultGhConfigDir({
  platform = process.platform,
  env = process.env,
  homeDir = os.homedir(),
  existsFn = fs.existsSync,
} = {}) {
  const posixDir = path.join(homeDir, '.config', 'gh');
  if (platform === 'win32') {
    const appData = env.APPDATA || (env.USERPROFILE ? path.join(env.USERPROFILE, 'AppData', 'Roaming') : '');
    if (appData) {
      const winDir = path.join(appData, 'GitHub CLI');
      if (existsFn(path.join(winDir, 'hosts.yml'))) return winDir;
      if (existsFn(path.join(posixDir, 'hosts.yml'))) return posixDir;
      return winDir;
    }
  }
  return posixDir;
}

function parseBindAddr(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('[')) {
    const m = s.match(/^\[([^\]]+)\]:(\d+)$/);
    if (m) return { host: m[1], port: Number(m[2]) };
    return null;
  }
  const idx = s.lastIndexOf(':');
  if (idx > 0 && idx < s.length - 1) {
    const host = s.slice(0, idx).trim();
    const port = Number(s.slice(idx + 1).trim());
    if (host && Number.isFinite(port) && port >= 1 && port <= 65535) {
      return { host, port: Math.floor(port) };
    }
  }
  return null;
}

class Settings {
  constructor(overrides = {}) {
    this.host = overrides.host ?? process.env.GITGW_HOST ?? '0.0.0.0';
    this.port = overrides.port ?? parseIntEnv('GITGW_PORT', 8000);
    this.noAuth = overrides.noAuth !== undefined ? Boolean(overrides.noAuth) : parseStrictBoolEnv('GITGW_NO_AUTH', false);
    this.publicBaseUrl = (overrides.publicBaseUrl ?? process.env.GITGW_PUBLIC_URL ?? '').replace(/\/+$/, '');
    this.trustProxyHeaders = overrides.trustProxyHeaders ?? parseBoolEnv('GITGW_TRUST_PROXY', false);
    const defaultHops = this.trustProxyHeaders ? 1 : 0;
    this.trustProxyHops = overrides.trustProxyHops ?? parseIntEnv('GITGW_TRUST_PROXY_HOPS', defaultHops);
    const rawTrustedProxies = overrides.trustedProxies ?? process.env.GITGW_TRUSTED_PROXIES ?? '172.16.0.0/12';
    this.trustedProxies = Array.isArray(rawTrustedProxies)
      ? rawTrustedProxies
      : String(rawTrustedProxies).split(',').map((s) => s.trim()).filter(Boolean);
    this.trustXRealIp = overrides.trustXRealIp ?? parseBoolEnv('GITGW_TRUST_X_REAL_IP', false);

    this.explicitGithubToken = overrides.githubToken !== undefined ? overrides.githubToken : null;
    this.githubToken = overrides.githubToken ?? process.env.GITGW_GH_TOKEN ?? '';
    this.useGhCli = overrides.useGhCli ?? parseBoolEnv('GITGW_USE_GH_CLI', true);
    this.allowGhCliFallback = overrides.allowGhCliFallback ?? true;
    this.ghConfigDir = overrides.ghConfigDir ?? process.env.GITGW_GH_CONFIG_DIR ?? defaultGhConfigDir();
    this.ghCliPath = overrides.ghCliPath ?? process.env.GITGW_GH_CLI_PATH ?? 'gh';
    this.githubWebBase = (overrides.githubWebBase ?? process.env.GITGW_GITHUB_WEB_BASE ?? 'https://github.com').replace(/\/+$/, '');
    this.githubApiBase = (overrides.githubApiBase ?? process.env.GITGW_GITHUB_API_BASE ?? 'https://api.github.com').replace(/\/+$/, '');

    this.adminToken = overrides.adminToken ?? process.env.GITGW_ADMIN_TOKEN ?? '';
    const rawGitOwner = overrides.gitOwner !== undefined
      ? overrides.gitOwner
      : (process.env.GITGW_OWNER ?? '');
    this.gitOwner = String(rawGitOwner || '').trim();
    this.defaultBaseBranch = overrides.defaultBaseBranch ?? process.env.GITGW_DEFAULT_BASE_BRANCH ?? 'main';

    const rawContentDir = overrides.contentDir !== undefined ? overrides.contentDir : (process.env.GITGW_CONTENT_DIR || '');
    this.contentDir = rawContentDir ? path.resolve(rawContentDir) : null;

    const rawTempDir = overrides.tempDir ?? process.env.GITGW_TEMP_DIR ?? path.join(os.tmpdir(), 'git-gateway');
    this.tempDir = path.resolve(rawTempDir);

    const rawCacheDir = (overrides.cacheDir !== undefined && overrides.cacheDir !== null && String(overrides.cacheDir).trim() !== '')
      ? overrides.cacheDir
      : (process.env.GITGW_CACHE_DIR && process.env.GITGW_CACHE_DIR.trim() !== ''
        ? process.env.GITGW_CACHE_DIR
        : path.join(this.tempDir, 'bare-cache'));
    this.cacheDir = path.resolve(rawCacheDir);
    const rawMaxCachedRepos = overrides.maxCachedRepos ?? parseIntEnv('GITGW_MAX_CACHED_REPOS', 50);
    this.maxCachedRepos = Number.isFinite(rawMaxCachedRepos) && rawMaxCachedRepos >= 1 ? Math.floor(rawMaxCachedRepos) : 50;

    this.repoRulesFile = overrides.repoRulesFile !== undefined
      ? (overrides.repoRulesFile ? path.resolve(overrides.repoRulesFile) : null)
      : (process.env.GITGW_REPO_RULES_FILE ? path.resolve(process.env.GITGW_REPO_RULES_FILE) : null);

    this.inlineRules = overrides.inlineRules !== undefined
      ? overrides.inlineRules
      : (process.env.GITGW_ALLOWED_REPOS
        ? process.env.GITGW_ALLOWED_REPOS.split(',').map((s) => s.trim()).filter(Boolean)
        : null);

    this.repoAliases = overrides.repoAliases ?? parseRepoAliases(process.env.GITGW_REPO_ALIASES || '');

    // SECURITY: GITGW_BLOCKED_PATCH_PATHS is ADDITIVE by default so built-in
    // defaults can never be shrunk away by a typo or stray env var, only
    // extended. Use GITGW_BLOCKED_PATCH_PATHS_MODE=replace to opt into full override.
    this.blockedPatchPaths = resolveBlockedPatchPaths(overrides, process.env);
    this.allowSymlinkPatches = overrides.allowSymlinkPatches ?? parseBoolEnv('GITGW_ALLOW_SYMLINK_PATCHES', false);
    this.maxPatchBytes = overrides.maxPatchBytes ?? parseIntEnv('GITGW_MAX_PATCH_BYTES', 5 * 1024 * 1024);
    this.maxGitProxyBodyBytes = overrides.maxGitProxyBodyBytes ?? parseIntEnv('GITGW_MAX_GIT_PROXY_BODY_BYTES', 16 * 1024 * 1024);
    this.maxLogBytes = overrides.maxLogBytes ?? parseIntEnv('GITGW_MAX_LOG_BYTES', 2 * 1024 * 1024);
    this.gitTimeoutSeconds = overrides.gitTimeoutSeconds ?? parseIntEnv('GITGW_GIT_TIMEOUT_SECONDS', 120);

    this._matcher = new RepoRuleMatcher({
      rulesFile: this.repoRulesFile,
      inlineRules: this.inlineRules,
    });

    this.patchApiKey = overrides.patchApiKey !== undefined ? overrides.patchApiKey : (process.env.GITGW_PATCH_API_KEY || '');
    this.patchKeysFile = overrides.patchKeysFile !== undefined
      ? (overrides.patchKeysFile ? path.resolve(overrides.patchKeysFile) : null)
      : (process.env.GITGW_PATCH_KEYS_FILE ? path.resolve(process.env.GITGW_PATCH_KEYS_FILE) : null);
    this.patchKeys = overrides.patchKeys !== undefined ? overrides.patchKeys : (process.env.GITGW_PATCH_KEYS || '');
    this.patchAuthRequired = overrides.patchAuthRequired ?? parseBoolEnv('GITGW_PATCH_AUTH_REQUIRED', false);
    this._patchKeyStore = new PatchKeyStore({
      keysFile: this.patchKeysFile,
      inlineKeys: this.patchKeys,
      sharedKey: this.patchApiKey,
      authRequired: this.patchAuthRequired,
    });

    this._tokenResolved = false;
    this._cachedToken = '';
    this._tokenSource = 'none';
  }

  validateStartup() {
    const warnings = [];
    if (this.noAuth) {
      warnings.push('WARN: [git-gateway] RUNNING IN EXPLICIT NO-AUTH MODE (CI/SELF-TEST ONLY)');
    } else {
      const tok = String(this.adminToken || '').trim();
      if (!tok || tok.toLowerCase().startsWith('change-me-') || tok.length < 16) {
        throw new Error(
          'GITGW_ADMIN_TOKEN must be non-empty, must not start with "change-me-", and must be at least 16 characters long (or set GITGW_NO_AUTH=true for CI/self-test only)'
        );
      }
    }
    // 白名单写错在运行期是静默的：ipMatchesTrusted 直接跳过该条，对端一律按不可信处理，
    // 转发头整条被丢弃。只有启动时说出来，「写了 nginx 地址却不生效」才不用靠翻日志排查。
    const audit = auditTrustedProxies(this.trustedProxies);
    for (const bad of audit.invalid) {
      warnings.push(`WARN: [git-gateway] GITGW_TRUSTED_PROXIES 条目「${bad.rule}」不会生效：${bad.reason}`);
    }
    for (const wide of audit.open) {
      warnings.push(
        `WARN: [git-gateway] GITGW_TRUSTED_PROXIES 条目「${wide}」匹配所有对端：任何客户端都能伪造 ` +
          'CF-Connecting-IP 自选锁定 key，管理员口令的渐进锁定同时失效。仅调试时这样配。'
      );
    }
    if (this.trustProxyHeaders && audit.valid.length === 0) {
      warnings.push(
        'WARN: [git-gateway] GITGW_TRUST_PROXY=true 但 GITGW_TRUSTED_PROXIES ' +
          (audit.invalid.length > 0 ? `里 ${audit.invalid.length} 条条目全部非法（见上）` : '为空') +
          '：没有对端被授权，所有客户端塌缩为代理 IP 这一个锁定 key。'
      );
    }
    return { ok: true, warning: warnings.length > 0 ? warnings.join('\n') : null };
  }

  activeRules() {
    return this._matcher.getRules();
  }

  isRepoAllowed(owner, repo) {
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) {
      return false;
    }
    if (this.gitOwner && owner.toLowerCase() !== this.gitOwner.toLowerCase()) {
      return false;
    }
    return this._matcher.isAllowed(owner, repo);
  }

  authenticatePatch(req, owner, repo) {
    return this._patchKeyStore.authenticate(req, owner, repo);
  }

  patchAuthInfo() {
    return this._patchKeyStore.info();
  }

  resolveGithubToken() {
    // An explicitly supplied token always wins. This covers BOTH the
    // constructor argument and a GITHUB_TOKEN / GH_TOKEN set in the process
    // environment: an operator who exports a token expects it to be used, not
    // silently overridden by whatever the host `gh` CLI happens to be logged
    // into.
    if (this.explicitGithubToken) {
      this._tokenSource = 'env/arg';
      return this.explicitGithubToken;
    }
    if (this.githubToken) {
      this._tokenSource = 'env/arg';
      return this.githubToken;
    }
    if (this._tokenResolved) return this._cachedToken;
    this._tokenResolved = true;

    // 1. Fall back to borrowing host gh credentials (hosts.yml mount or GH_CLI_PATH / gh CLI)
    if (this.useGhCli && this.allowGhCliFallback) {
      const yamlToken = parseGhHostsToken(path.join(this.ghConfigDir, 'hosts.yml'));
      if (yamlToken) {
        this._cachedToken = yamlToken;
        this._tokenSource = 'gh_hosts_yml';
        return yamlToken;
      }
      try {
        const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(this.ghCliPath);
        const out = execFileSync(this.ghCliPath, ['auth', 'token'], {
          encoding: 'utf-8',
          timeout: 5000,
          stdio: ['ignore', 'pipe', 'ignore'],
          shell: useShell,
        }).trim();
        if (out) {
          this._cachedToken = out;
          this._tokenSource = 'gh_cli';
          return out;
        }
      } catch {
        // gh not installed or not logged in
      }
    }

    this._tokenSource = 'none';
    return '';
  }

  tokenSource() {
    this.resolveGithubToken();
    return this._tokenSource;
  }

  tokenHint() {
    if (this.resolveGithubToken()) return null;
    return 'No GitHub token found. Mount host gh config dir (hosts.yml via GITGW_GH_CONFIG_DIR; on Windows native gh uses %APPDATA%\\GitHub CLI), set GITGW_GH_CLI_PATH, or configure GITGW_GH_TOKEN.';
  }

  isPatchPathBlocked(relPath) {
    let normalized = String(relPath || '').replace(/\\/g, '/').trim();
    if (!normalized) return false;
    normalized = posix.normalize(normalized).replace(/^\/+/, '');
    if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
      return true;
    }
    const lowerPath = normalized.toLowerCase();
    for (const pat of this.blockedPatchPaths) {
      const patNorm = pat.trim().replace(/^\/+/, '').toLowerCase();
      if (fnmatchCase(lowerPath, patNorm)) return true;
    }
    return false;
  }

  resolveRepoPath(rawPath) {
    const cleaned = String(rawPath || '').replace(/^\/+|\/+$/g, '');
    if (!cleaned) return null;
    const cleanedNoGit = cleaned.endsWith('.git') ? cleaned.slice(0, -4) : cleaned;

    if (Object.prototype.hasOwnProperty.call(this.repoAliases, cleanedNoGit)) {
      const target = this.repoAliases[cleanedNoGit].replace(/^\/+|\/+$/g, '');
      const parts = target.split('/');
      if (parts.length === 2 && isValidRepoSegment(parts[0]) && isValidRepoSegment(parts[1])) {
        return { repoPath: cleanedNoGit, owner: parts[0], repo: parts[1] };
      }
      return null;
    }

    const parts = cleaned.split('/');
    if (parts.length === 2 && parts[0] && parts[1]) {
      const owner = parts[0];
      const repo = parts[1].endsWith('.git') ? parts[1].slice(0, -4) : parts[1];
      if (isValidRepoSegment(owner) && isValidRepoSegment(repo)) {
        return { repoPath: `${owner}/${repo}`, owner, repo };
      }
    }
    return null;
  }

  splitRepoAndSuffix(fullPath) {
    const cleaned = String(fullPath || '').replace(/^\/+|\/+$/g, '');
    if (!cleaned) return null;

    // 1. Check longest alias prefix first
    const sortedAliases = Object.keys(this.repoAliases).sort((a, b) => b.length - a.length);
    for (const alias of sortedAliases) {
      for (const candidate of [`${alias}.git`, alias]) {
        if (cleaned === candidate || cleaned.startsWith(`${candidate}/`)) {
          const resolved = this.resolveRepoPath(alias);
          if (!resolved) continue;
          const suffix = cleaned.length > candidate.length ? cleaned.slice(candidate.length + 1) : '';
          return { ...resolved, suffix };
        }
      }
    }

    // 2. Fallback to <owner>/<repo>[.git][/<suffix>]
    const parts = cleaned.split('/');
    if (parts.length < 2) return null;
    const owner = parts[0];
    let repo = parts[1];
    if (repo.endsWith('.git')) repo = repo.slice(0, -4);
    if (!isValidRepoSegment(owner) || !isValidRepoSegment(repo)) return null;
    const suffix = parts.slice(2).join('/');
    return { repoPath: `${owner}/${repo}`, owner, repo, suffix };
  }
}

module.exports = {
  Settings,
  RepoRuleMatcher,
  DEFAULT_BLOCKED_PATHS,
  REPO_SEGMENT_RE,
  isValidRepoSegment,
  fnmatchCase,
  globToRegExp,
  parseBoolEnv,
  parseRepoAliases,
  defaultGhConfigDir,
};
