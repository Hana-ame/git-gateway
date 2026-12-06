// src/app.js — Zero-dependency Node.js HTTP server & route dispatcher for git-gateway
'use strict';

const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { isValidRepoSegment } = require('./config');
const { ContentStore } = require('./store');
const { GitHubClient, GitHubAPIError, parseIpv6ToBigInt } = require('./githubClient');
const { GitPatchEngine, PatchValidationError } = require('./gitOps');
const { handleGitSmartHttp, readBoundedBody } = require('./gitProxy');
const { validatePatchSubmission } = require('./models');
const { safeTokenEqual } = require('./patchAuth');
const { renderAgentLanding, renderTodoPage } = require('./promptRenderer');
const { renderAdminHtml } = require('./adminUi');

const VERSION = '3.4.5-node';
const PR_CI_RE = /^prs\/(\d+)\/ci$/;
const PR_LOGS_RE = /^prs\/(\d+)\/logs$/;
const JOB_LOGS_RE = /^actions\/jobs\/(\d+)\/logs$/;

const VALID_HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*|\[[0-9A-Fa-f:]+\])(?::(\d{1,5}))?$/;

function buildAdminSecurityHeaders(nonce) {
  const scriptSrc = nonce ? `'nonce-${nonce}'` : "'unsafe-inline'";
  return {
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': `default-src 'self'; script-src 'self' ${scriptSrc}; style-src 'unsafe-inline'; frame-ancestors 'none'`,
  };
}

function sendAdminHtml(res) {
  const nonce = crypto.randomBytes(16).toString('base64');
  return sendText(res, 200, renderAdminHtml({ nonce }), 'text/html; charset=utf-8', buildAdminSecurityHeaders(nonce));
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendText(res, status, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  const body = String(text ?? '');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function isValidHostHeader(value) {
  const s = String(value || '').trim();
  if (!s || s.length > 255) return false;
  const m = VALID_HOST_RE.exec(s);
  if (!m) return false;
  if (m[1] !== undefined) {
    const port = Number.parseInt(m[1], 10);
    if (!Number.isFinite(port) || port < 1 || port > 65535) return false;
  }
  return true;
}

function wantsJson(req, urlObj) {
  const fmt = (urlObj.searchParams.get('format') || '').toLowerCase();
  if (fmt === 'json') return true;
  if (['md', 'markdown', 'text', 'plain'].includes(fmt)) return false;
  const accept = String(req.headers.accept || '').toLowerCase();
  return accept.includes('application/json') && !accept.includes('text/markdown') && !accept.includes('text/plain');
}

function pickRightmostHop(headerVal, hops) {
  const parts = String(headerVal || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  const idx = Math.max(0, parts.length - Math.max(1, hops));
  return parts[idx];
}

function inferBaseUrl(req, settings) {
  if (settings.publicBaseUrl) return settings.publicBaseUrl;
  let proto = 'http';
  const fallbackHost = `${settings.host}:${settings.port}`;
  let host = isValidHostHeader(req.headers.host) ? String(req.headers.host).trim() : fallbackHost;
  const socketIp = normalizeIp(req.socket?.remoteAddress || 'unknown');
  const hops = Number.isInteger(settings.trustProxyHops)
    ? Math.max(0, settings.trustProxyHops)
    : (settings.trustProxyHeaders ? 1 : 0);
  if (settings.trustProxyHeaders && hops > 0 && ipMatchesTrusted(socketIp, settings.trustedProxies)) {
    if (req.headers['x-forwarded-proto']) {
      const candidateProto = pickRightmostHop(req.headers['x-forwarded-proto'], hops).toLowerCase();
      if (candidateProto === 'http' || candidateProto === 'https') {
        proto = candidateProto;
      }
    }
    if (req.headers['x-forwarded-host']) {
      const candidateHost = pickRightmostHop(req.headers['x-forwarded-host'], hops);
      if (isValidHostHeader(candidateHost)) {
        host = candidateHost;
      }
    }
  }
  return `${proto}://${host}`.replace(/\/+$/, '');
}

function parseIntParam(urlObj, name, { defaultVal, min, max }) {
  const raw = urlObj.searchParams.get(name);
  if (raw === null || raw === '') return { ok: true, value: defaultVal };
  if (!/^-?\d+$/.test(raw.trim())) {
    return { ok: false, error: `invalid integer for query param '${name}': '${raw}'` };
  }
  const n = Number.parseInt(raw.trim(), 10);
  return { ok: true, value: Math.max(min, Math.min(max, n)) };
}

function createAdminAuthGuard() {
  const records = new Map();
  const MAX_ENTRIES = 10000;
  function prune(now) {
    if (records.size < MAX_ENTRIES) return;
    for (const [k, rec] of records.entries()) {
      if (rec.lockedUntil <= now && now - rec.lastFailAt > 15 * 60 * 1000) records.delete(k);
    }
    while (records.size >= MAX_ENTRIES) {
      const oldest = records.keys().next().value;
      if (oldest === undefined) break;
      records.delete(oldest);
    }
  }
  return {
    checkLocked(ip, now = Date.now()) {
      const rec = records.get(ip);
      if (rec && rec.lockedUntil > now) {
        return { locked: true, retryAfterSec: Math.max(1, Math.ceil((rec.lockedUntil - now) / 1000)) };
      }
      return { locked: false, retryAfterSec: 0 };
    },
    recordFailure(ip, now = Date.now()) {
      prune(now);
      const prev = records.get(ip);
      const failures = prev && now - prev.lastFailAt <= 15 * 60 * 1000 ? prev.failures + 1 : 1;
      let lockSec = 0;
      if (failures >= 6) lockSec = 900;
      else if (failures === 5) lockSec = 300;
      else if (failures === 4) lockSec = 60;
      const lockedUntil = lockSec > 0 ? now + lockSec * 1000 : 0;
      records.set(ip, { failures, lastFailAt: now, lockedUntil });
      return { locked: lockSec > 0, retryAfterSec: lockSec };
    },
    recordSuccess(ip) {
      records.delete(ip);
    },
  };
}

/** `::ffff:7f00:1` 这种十六进制写法的 IPv4-mapped 地址（Node 在某些路径上会给）。 */
const HEX_MAPPED_IPV6_RE = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

function normalizeIp(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'unknown';
  // IPv6 zone id（fe80::1%eth0）不参与匹配
  const pct = s.indexOf('%');
  const bare = pct >= 0 ? s.slice(0, pct) : s;
  if (!bare) return 'unknown';
  // `::ffff:` 后面是十六进制而不是点分时，直接切 7 个字符只会得到 `7f00:1` 这种
  // 半截值 —— 既不是合法 IPv4 也不是合法 IPv6，白名单与限流桶会一起静默失效。
  const mapped = HEX_MAPPED_IPV6_RE.exec(bare);
  if (mapped) {
    const hi = parseInt(mapped[1], 16);
    const lo = parseInt(mapped[2], 16);
    return `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
  }
  if (bare.startsWith('::ffff:')) {
    const rest = bare.slice(7);
    if (net.isIP(rest) === 4) return rest;
  }
  return bare;
}

/**
 * 严格解析一个 IP 字面量。
 * 头里的值来自网络：可能是域名、带端口、逗号拼接的多值，只接受 net.isIP 认可的裸地址；
 * 非法值返回 null，调用方退回 socket IP。
 */
function parseIpLiteral(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 64) return null;
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIP(bare) === 0) return null;
  return normalizeIp(bare);
}

function ipv4ToUint32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = (out << 8) | n;
  }
  return out >>> 0;
}

/**
 * IPv6 字面量 → 128-bit 大整数，只接受 `net.isIP()` 认可的形态。
 *
 * 展开器复用 `githubClient` 里那份（SSRF 判定用的同一算法），外面补两道门：
 * 剥方括号、按 zone 截断。`githubClient` 的调用点只喂已校验的主机名，这里的输入
 * 是配置字符串与 socket 地址，必须自己收口。
 */
function ipv6ToBigInt(raw) {
  const s = String(raw || '').replace(/^\[|\]$/g, '');
  if (net.isIP(s) !== 6) return null;
  return parseIpv6ToBigInt(s.split('%')[0]);
}

function parseIpAddress(raw) {
  const n = normalizeIp(raw);
  if (n === 'unknown') return null;
  const v4 = ipv4ToUint32(n);
  if (v4 !== null) return { family: 4, v4 };
  const v6 = ipv6ToBigInt(n);
  if (v6 === null) return null;
  // 任何写法的 IPv4-mapped（::ffff:127.0.0.1 / ::ffff:7f00:1 / ::FFFF:...）都折叠成
  // IPv4：同一台机器只因书写形态不同就落到不同白名单规则上，是最容易被忽略的绕过口。
  if (v6 >> 32n === 0xffffn) return { family: 4, v4: Number(v6 & 0xffffffffn) };
  return { family: 6, v6 };
}

/**
 * CIDR / 单 IP 匹配，IPv4 与 IPv6 各自按自身位宽比较（32 / 128）。
 *
 * 地址族必须一致：`0.0.0.0/0` 不匹配任何 IPv6 地址，`::/0` 也不匹配 IPv4。
 * 前缀长度按族校验，`1.2.3.4/64` 这种跨族前缀视为非法配置而不是当成 /32。
 */
function ipMatchesTrusted(ip, rules) {
  const target = parseIpAddress(ip);
  if (!target) return false;
  // 环回不再隐式可信：本机进程与远端攻击者的能力相同，必须靠白名单显式授权。
  for (const rawRule of rules || []) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    const slash = rule.indexOf('/');
    const net = parseIpAddress(slash === -1 ? rule : rule.slice(0, slash));
    if (!net || net.family !== target.family) continue;
    if (slash === -1) {
      if (target.family === 4 && net.family === 4 && target.v4 === net.v4) return true;
      if (target.family === 6 && net.family === 6 && target.v6 === net.v6) return true;
      continue;
    }
    const prefix = Number(rule.slice(slash + 1));
    const bits = target.family === 4 ? 32 : 128;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) continue;
    if (prefix === 0) return true;
    if (target.family === 4 && net.family === 4) {
      const mask = (0xffffffff << (32 - prefix)) >>> 0;
      if ((target.v4 & mask) === (net.v4 & mask)) return true;
      continue;
    }
    if (target.family === 6 && net.family === 6) {
      const shift = BigInt(128 - prefix);
      if (target.v6 >> shift === net.v6 >> shift) return true;
    }
  }
  return false;
}

function getClientIp(req, settingsOrTrust) {
  const socketIp = normalizeIp(req.socket?.remoteAddress || 'unknown');
  const trustProxy = typeof settingsOrTrust === 'boolean' ? settingsOrTrust : Boolean(settingsOrTrust?.trustProxyHeaders);
  const trustXRealIp = typeof settingsOrTrust === 'object' ? Boolean(settingsOrTrust?.trustXRealIp) : false;
  const hops = typeof settingsOrTrust === 'object' && Number.isInteger(settingsOrTrust?.trustProxyHops)
    ? Math.max(0, settingsOrTrust.trustProxyHops)
    : (trustProxy ? 1 : 0);
  const trustedProxies = typeof settingsOrTrust === 'object' && Array.isArray(settingsOrTrust?.trustedProxies)
    ? settingsOrTrust.trustedProxies
    : ['172.16.0.0/12'];

  if (trustProxy && hops > 0 && ipMatchesTrusted(socketIp, trustedProxies)) {
    // 唯一权威来源：nginx 用 `$remote_addr` 覆写的单值头（Cloudflare 的标准头名）。
    const fromCfHeader = parseIpLiteral(req.headers['cf-connecting-ip']);
    if (fromCfHeader) return fromCfHeader;
    // 兼容尚未升级的 nginx。两条回退分支同样过 parseIpLiteral：X-Real-IP 与 XFF
    // 都是攻击者可达的字符串，直接拿去做锁定 key 会让 "garbage" 各自占一个桶，
    // 轮换垃圾值即可绕开管理员口令的渐进锁定。解析失败则落回 socketIp。
    if (trustXRealIp) {
      const fromRealIp = parseIpLiteral(req.headers['x-real-ip']);
      if (fromRealIp) return fromRealIp;
    }
    const parts = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) {
      const idx = Math.max(0, parts.length - hops);
      const hop = parseIpLiteral(parts[idx]);
      if (hop) return hop;
    }
  }
  return socketIp;
}

function verifyAdmin(req, settings, adminGuard = null) {
  if (settings.noAuth) {
    return { ok: true };
  }
  if (!settings.adminToken) {
    return { ok: false, status: 503, error: 'GITGW_ADMIN_TOKEN is not configured on the server' };
  }
  const ip = getClientIp(req, settings);
  if (adminGuard) {
    const lock = adminGuard.checkLocked(ip);
    if (lock.locked) {
      return { ok: false, status: 429, error: `too many failed admin attempts; retry after ${lock.retryAfterSec}s` };
    }
  }
  const auth = String(req.headers.authorization || '');
  let token = '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    token = auth.slice(7).trim();
  } else if (req.headers['x-admin-token']) {
    token = String(req.headers['x-admin-token']).trim();
  }
  if (!safeTokenEqual(token, settings.adminToken)) {
    if (adminGuard) {
      const fail = adminGuard.recordFailure(ip);
      if (fail.locked) {
        return { ok: false, status: 429, error: `too many failed admin attempts; retry after ${fail.retryAfterSec}s` };
      }
    }
    return { ok: false, status: 401, error: 'invalid admin token' };
  }
  if (adminGuard) adminGuard.recordSuccess(ip);
  return { ok: true };
}

async function readContentBody(req, maxBytes = 2 * 1024 * 1024) {
  const raw = await readBoundedBody(req, maxBytes);
  if (raw === null) return { ok: false, status: 413, error: 'body too large' };
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  const text = raw.toString('utf-8');
  if (ctype.includes('application/json')) {
    try {
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed.content !== 'string') {
        return { ok: false, status: 400, error: 'JSON body must include string field "content"' };
      }
      return { ok: true, content: parsed.content };
    } catch {
      return { ok: false, status: 400, error: 'invalid JSON body' };
    }
  }
  return { ok: true, content: text };
}

function formatLogsAsText(data) {
  const lines = [
    `# CI/CD Logs — ${data.repo} PR #${data.pr_number} (${String(data.head_sha || '').slice(0, 7)})`,
    '',
  ];
  const jobs = data.jobs || [];
  if (jobs.length === 0) {
    lines.push('(No matching jobs found. Pass ?all=1 to include non-failed jobs.)');
    return lines.join('\n') + '\n';
  }
  for (const job of jobs) {
    lines.push(`=== Job #${job.job_id}: ${job.name} [${job.conclusion || job.status}] ===`);
    if (job.failed_steps && job.failed_steps.length > 0) {
      lines.push(`Failed steps: ${job.failed_steps.join(', ')}`);
    }
    lines.push(job.log || '(empty log)');
    lines.push('');
  }
  return lines.join('\n');
}

function createGatewayHandler(settings) {
  const adminGuard = createAdminAuthGuard();
  const patchAuthGuard = createAdminAuthGuard();
  const store = new ContentStore(settings.contentDir);
  const gh = new GitHubClient(settings);
  const gitEngine = new GitPatchEngine(settings);

  async function handlePatchSubmission(req, res, urlObj, owner, repo, repoBaseUrl) {
    let patchAuth;
    if (settings.noAuth) {
      patchAuth = { ok: true, mode: 'no_auth', nickname: null };
    } else {
      const ip = getClientIp(req, settings);
      const patchAuthEnabled = settings.patchAuthInfo().enabled;
      if (patchAuthEnabled) {
        const lock = patchAuthGuard.checkLocked(ip);
        if (lock.locked) {
          return sendJson(res, 429, {
            ok: false,
            status: 'failed',
            repo: `${owner}/${repo}`,
            error: 'too many failed auth attempts',
            detail: `too many failed auth attempts; retry after ${lock.retryAfterSec}s`,
          });
        }
      }
      patchAuth = settings.authenticatePatch(req, owner, repo);
      if (!patchAuth.ok) {
        if (patchAuth.status === 401) {
          const fail = patchAuthGuard.recordFailure(ip);
          if (fail.locked) {
            return sendJson(res, 429, {
              ok: false,
              status: 'failed',
              repo: `${owner}/${repo}`,
              error: 'too many failed auth attempts',
              detail: `too many failed auth attempts; retry after ${fail.retryAfterSec}s`,
            });
          }
        }
        return sendJson(res, patchAuth.status, {
          ok: false,
          status: 'failed',
          repo: `${owner}/${repo}`,
          error: patchAuth.error,
          detail: patchAuth.detail,
        });
      }
      if (patchAuthEnabled && patchAuth.mode !== 'open') {
        patchAuthGuard.recordSuccess(ip);
      }
    }

    const rawBody = await readBoundedBody(req, settings.maxPatchBytes);
    if (rawBody === null) {
      return sendJson(
        res,
        413,
        { ok: false, error: `patch exceeds limit (${settings.maxPatchBytes} bytes)` },
        { Connection: 'close' }
      );
    }

    const ctype = String(req.headers['content-type'] || '').toLowerCase();
    let rawInput;
    try {
      if (ctype.includes('application/json')) {
        rawInput = JSON.parse(rawBody.toString('utf-8'));
      } else {
        const q = urlObj.searchParams;
        const createPrRaw = (q.get('create_pr') || 'true').toLowerCase();
        rawInput = {
          nickname: q.get('nickname') || '',
          base_branch: q.get('base_branch') || '',
          base_commit: q.get('base_commit') || null,
          message: q.get('message') || req.headers['x-commit-message'] || 'agent patch',
          patch: rawBody.toString('utf-8'),
          pr_title: q.get('pr_title') || null,
          pr_body: q.get('pr_body') || null,
          create_pr: !['0', 'false', 'no'].includes(createPrRaw),
          patch_mode: q.get('patch_mode') || 'auto',
        };
      }
    } catch (err) {
      return sendJson(res, 400, { ok: false, status: 'failed', error: 'invalid submission', detail: err.message });
    }

    if (patchAuth.mode === 'key' && rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
      const providedNick = String(rawInput.nickname || '').trim();
      if (providedNick && providedNick.toLowerCase() !== patchAuth.nickname.toLowerCase()) {
        return sendJson(res, 403, {
          ok: false,
          status: 'failed',
          repo: `${owner}/${repo}`,
          error: 'nickname mismatch',
          detail: `nickname '${providedNick}' does not match key owner '${patchAuth.nickname}'`,
        });
      }
      rawInput.nickname = patchAuth.nickname;
    }

    let sub;
    try {
      sub = validatePatchSubmission(rawInput, settings.defaultBaseBranch);
    } catch (err) {
      return sendJson(res, 400, { ok: false, status: 'failed', error: 'invalid submission', detail: err.message });
    }

    let result;
    try {
      result = await gitEngine.applyAndPush(owner, repo, {
        nickname: sub.nickname,
        baseBranch: sub.base_branch,
        baseBranchExplicit: sub.base_branch_explicit,
        baseCommit: sub.base_commit,
        message: sub.message,
        patchText: sub.patch,
        patchMode: sub.patch_mode,
      });
    } catch (err) {
      if (err instanceof PatchValidationError) {
        return sendJson(res, err.statusCode, {
          ok: false,
          status: 'failed',
          repo: `${owner}/${repo}`,
          nickname: sub.nickname,
          base_branch: sub.base_branch,
          error: err.error,
          detail: err.detail,
        });
      }
      return sendJson(res, 500, { ok: false, status: 'failed', error: 'patch apply failed', detail: err.message });
    }

    const resp = {
      ok: true,
      status: result.status,
      repo: `${owner}/${repo}`,
      nickname: sub.nickname,
      base_branch: result.base_branch,
      target_branch: result.target_branch,
      base_commit: result.base_commit,
      commit_sha: result.commit_sha,
      commit_short: result.commit_short,
      message: sub.message,
      pr_number: null,
      pr_url: null,
      pr_reused: false,
      ci_status_url: null,
      ci_logs_url: null,
      error: null,
      detail: null,
      elapsed_ms: result.elapsed_ms,
    };

    if (sub.create_pr) {
      const prTitle = sub.pr_title || `[${sub.nickname}] ${sub.message.split(/\r?\n/)[0].slice(0, 120)}`;
      const prBody =
        sub.pr_body ||
        `Automated CI/CD PR submitted via git-gateway.\n\n- **Contributor nickname**: \`${sub.nickname}\`\n- **Target branch**: \`${result.target_branch}\` → \`${result.base_branch}\`\n- **Base commit**: \`${result.base_commit.slice(0, 12)}\`\n- **Latest commit**: \`${result.commit_short}\`\n`;
      try {
        const pr = await gh.ensurePr(owner, repo, {
          headBranch: result.target_branch,
          baseBranch: result.base_branch,
          title: prTitle,
          body: prBody,
        });
        resp.pr_number = pr.prNumber;
        resp.pr_url = pr.prUrl;
        resp.pr_reused = pr.reused;
        resp.ci_status_url = `${repoBaseUrl}/prs/${pr.prNumber}/ci`;
        resp.ci_logs_url = `${repoBaseUrl}/prs/${pr.prNumber}/logs`;
      } catch (err) {
        resp.detail = `pushed to ${result.target_branch}, but PR creation failed: ${err.message}`;
      }
    }

    return sendJson(res, 200, resp);
  }

  return async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${isValidHostHeader(req.headers.host) ? req.headers.host : 'localhost'}`);
      let pathname;
      try {
        pathname = decodeURIComponent(urlObj.pathname);
      } catch (err) {
        if (err instanceof URIError) {
          return sendJson(res, 400, { ok: false, error: 'invalid URL encoding in path' });
        }
        throw err;
      }
      const method = (req.method || 'GET').toUpperCase();
      const base = inferBaseUrl(req, settings);

      const sendHealth = () => {
        const storeInfo = store.info();
        return sendJson(res, 200, {
          ok: true,
          version: VERSION,
          runtime: 'node',
          no_auth: Boolean(settings.noAuth),
          git_owner: settings.gitOwner || null,
          github_token_configured: Boolean(settings.resolveGithubToken()),
          github_token_source: settings.tokenSource(),
          admin_token_configured: Boolean(settings.adminToken),
          repo_rules_configured: Boolean(settings.repoRulesFile),
          repo_rules_count: settings.activeRules().length,
          repo_aliases: settings.repoAliases,
          local_storage: 'persistent bare repo cache + ephemeral git worktrees',
          patch_auth: settings.patchAuthInfo(),
          content_store: {
            mode: storeInfo.mode,
            configured: storeInfo.configured,
            degraded: Boolean(storeInfo.degraded_reason),
            // 降级必须能解释原因：运维看到 mode=memory 却不知道是「没配目录」还是
            // 「目录不可写」，只能靠翻容器日志。v3.3.0 的重构一度把这两个诊断字段
            // 从白名单里漏掉，degraded 恒为 true 却无 reason 可查。
            degraded_reason: storeInfo.degraded_reason,
            last_error: storeInfo.last_error,
            global_prompt_customized: storeInfo.global_prompt_customized,
            repo_prompt_count: storeInfo.repo_prompt_count,
            repo_todo_count: storeInfo.repo_todo_count,
          },
        });
      };

      const sendRepos = () => {
        const seen = new Map();
        for (const rawRule of settings.activeRules()) {
          const rule = rawRule.trim().replace(/^\/+|\/+$/g, '');
          if (!rule || rule.startsWith('!') || /[*?[]/.test(rule)) continue;
          const parts = rule.split('/');
          if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
          const [owner, repo] = parts;
          if (!settings.isRepoAllowed(owner, repo)) continue;
          const id = `${owner}/${repo}`;
          seen.set(id, {
            id,
            owner,
            repo,
            path: id,
            aliases: [],
            todo_url: `${base}/${id}/todo`,
            prs_url: `${base}/${id}/prs`,
          });
        }
        for (const [alias, target] of Object.entries(settings.repoAliases)) {
          const parts = target.replace(/^\/+|\/+$/g, '').split('/');
          if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
          const [owner, repo] = parts;
          if (!settings.isRepoAllowed(owner, repo)) continue;
          const id = `${owner}/${repo}`;
          if (!seen.has(id)) {
            seen.set(id, {
              id,
              owner,
              repo,
              path: alias,
              aliases: [alias],
              todo_url: `${base}/${alias}/todo`,
              prs_url: `${base}/${alias}/prs`,
            });
          } else {
            const entry = seen.get(id);
            if (!entry.aliases.includes(alias)) entry.aliases.push(alias);
          }
        }
        const repos = Array.from(seen.values()).sort((a, b) => a.id.toLowerCase().localeCompare(b.id.toLowerCase()));
        return sendJson(res, 200, {
          ok: true,
          count: repos.length,
          repos,
          aliases: settings.repoAliases,
          rules_count: settings.activeRules().length,
        });
      };

      const handleAdminRequest = async (adminSubpath, nsOwner) => {
        if (adminSubpath === '') {
          if (
            method === 'GET' &&
            !wantsJson(req, urlObj) &&
            String(req.headers.accept || '').toLowerCase().includes('text/html')
          ) {
            return sendAdminHtml(res);
          }
          const auth = verifyAdmin(req, settings, adminGuard);
          if (!auth.ok) return sendJson(res, auth.status, { ok: false, detail: auth.error });
          return sendJson(res, 404, { ok: false, detail: 'admin path must end with /prompt or /todo' });
        }

        if (adminSubpath === 'prompt') {
          const auth = verifyAdmin(req, settings, adminGuard);
          if (!auth.ok) return sendJson(res, auth.status, { ok: false, detail: auth.error });
          if (method === 'GET') return sendJson(res, 200, { ok: true, ...store.getGlobalPrompt() });
          if (method === 'PUT') {
            const body = await readContentBody(req);
            if (!body.ok) return sendJson(res, body.status, { ok: false, detail: body.error });
            if (!body.content.trim()) return sendJson(res, 400, { ok: false, detail: 'prompt content cannot be empty' });
            return sendJson(res, 200, { ok: true, ...(await store.setGlobalPromptAsync(body.content)) });
          }
          return sendJson(res, 405, { ok: false, detail: 'method not allowed' });
        }

        const auth = verifyAdmin(req, settings, adminGuard);
        if (!auth.ok) return sendJson(res, auth.status, { ok: false, detail: auth.error });
        let rawRepo;
        let kind;
        if (adminSubpath.endsWith('/prompt')) {
          rawRepo = adminSubpath.slice(0, -'/prompt'.length);
          kind = 'prompt';
        } else if (adminSubpath.endsWith('/todo')) {
          rawRepo = adminSubpath.slice(0, -'/todo'.length);
          kind = 'todo';
        } else {
          return sendJson(res, 404, { ok: false, detail: 'admin path must end with /prompt or /todo' });
        }

        let resolved = settings.resolveRepoPath(rawRepo);
        if (!resolved && nsOwner && !rawRepo.includes('/') && isValidRepoSegment(rawRepo)) {
          resolved = settings.resolveRepoPath(`${nsOwner}/${rawRepo}`);
        }
        if (!resolved) return sendJson(res, 400, { ok: false, detail: `invalid repo path: '${rawRepo}'` });
        const { repoPath, owner, repo } = resolved;
        if (!settings.isRepoAllowed(owner, repo)) {
          return sendJson(res, 403, { ok: false, detail: `repo not allowed: ${owner}/${repo}` });
        }

        if (kind === 'prompt') {
          if (method === 'GET') {
            return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, repo_path: repoPath, ...store.getRepoPrompt(owner, repo) });
          }
          if (method === 'DELETE') {
            return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, deleted_override: await store.deleteRepoPromptAsync(owner, repo) });
          }
          if (method === 'PUT') {
            const body = await readContentBody(req);
            if (!body.ok) return sendJson(res, body.status, { ok: false, detail: body.error });
            if (!body.content.trim()) return sendJson(res, 400, { ok: false, detail: 'prompt content cannot be empty' });
            return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, repo_path: repoPath, ...(await store.setRepoPromptAsync(owner, repo, body.content)) });
          }
          return sendJson(res, 405, { ok: false, detail: 'method not allowed' });
        }

        // kind === 'todo'
        if (method === 'GET') {
          return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, repo_path: repoPath, ...store.getTodo(owner, repo) });
        }
        if (method === 'DELETE') {
          return sendJson(res, 405, { ok: false, detail: 'use PUT with empty/new content to update TODO' });
        }
        if (method === 'PUT') {
          const body = await readContentBody(req);
          if (!body.ok) return sendJson(res, body.status, { ok: false, detail: body.error });
          return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, repo_path: repoPath, ...(await store.setTodoAsync(owner, repo, body.content)) });
        }
        return sendJson(res, 405, { ok: false, detail: 'method not allowed' });
      };

      // 1. System endpoints (root paths preserved for git.* subdomain & backward compatibility)
      // Service descriptor is shared by '/' and the single-instance namespace root '/<GIT_OWNER>'.
      const buildServiceInfo = () => {
        const nsPrefix = settings.gitOwner ? `/${settings.gitOwner}` : '';
        return {
          service: 'git-gateway',
          version: VERSION,
          runtime: 'node',
          git_owner: settings.gitOwner || null,
          repo_rules_configured: Boolean(settings.repoRulesFile),
          repo_rules_count: settings.activeRules().length,
          repo_aliases: settings.repoAliases,
          usage: {
            list_repos: `GET ${base}${nsPrefix}/repos`,
            agent_instructions: `GET ${base}/<repo_path>`,
            todo_list: `GET ${base}/<repo_path>/todo`,
            clone_proxy_readonly: `git clone ${base}/<repo_path>.git`,
            submit_patch: `POST ${base}/<repo_path>/patches`,
            list_prs: `GET ${base}/<repo_path>/prs?nickname=<nick>`,
            pr_ci_status: `GET ${base}/<repo_path>/prs/<pr_number>/ci`,
            pr_ci_error_logs: `GET ${base}/<repo_path>/prs/<pr_number>/logs`,
          },
          admin_endpoints: {
            global_prompt: `GET/PUT ${nsPrefix}/admin/prompt`,
            repo_prompt: settings.gitOwner
              ? `GET/PUT/DELETE ${nsPrefix}/admin/<repo>/prompt`
              : 'GET/PUT/DELETE /admin/<repo_path>/prompt',
            repo_todo: settings.gitOwner
              ? `GET/PUT ${nsPrefix}/admin/<repo>/todo`
              : 'GET/PUT /admin/<repo_path>/todo',
          },
        };
      };

      if (pathname === '/' && method === 'GET') {
        return sendJson(res, 200, buildServiceInfo());
      }

      if (pathname === '/health' && method === 'GET') {
        return sendHealth();
      }

      if (pathname === '/repos' && method === 'GET') {
        return sendRepos();
      }

      // 2. Root Admin endpoints (/admin, /admin/, /admin/prompt, /admin/<repo_path>/prompt|todo)
      if (pathname === '/admin' || pathname === '/admin/' || pathname.startsWith('/admin/')) {
        const adminSubpath = pathname.replace(/^\/admin\/?/, '').replace(/^\/+|\/+$/g, '');
        return await handleAdminRequest(adminSubpath, null);
      }

      // 2b. Single-instance owner namespace endpoints (/<owner>, /<owner>/health, /<owner>/repos, /<owner>/admin/*)
      // Matched BEFORE the unified repository dispatcher so health/repos/admin are never confused with repo names.
      const trimmedPath = pathname.replace(/^\/+|\/+$/g, '');
      const segs = trimmedPath ? trimmedPath.split('/') : [];
      const firstSeg = segs[0] || '';
      const isOwnerNamespaceMatch =
        Boolean(settings.gitOwner) &&
        isValidRepoSegment(firstSeg) &&
        firstSeg.toLowerCase() === settings.gitOwner.toLowerCase();

      if (isOwnerNamespaceMatch) {
        const isHtmlRequest =
          !wantsJson(req, urlObj) &&
          String(req.headers.accept || '').toLowerCase().includes('text/html') &&
          (settings.gitOwner || !Object.prototype.hasOwnProperty.call(settings.repoAliases, firstSeg));

        if (segs.length === 1 && method === 'GET' && isHtmlRequest) {
          return sendAdminHtml(res);
        }
        // Namespace root doubles as the service descriptor for programmatic clients,
        // mirroring '/' so that /<GIT_OWNER> is a usable entry point on its own.
        if (segs.length === 1 && method === 'GET' && settings.gitOwner) {
          return sendJson(res, 200, buildServiceInfo());
        }
        if (segs.length === 2 && segs[1] === 'health') {
          if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
          return sendHealth();
        }
        if (segs.length === 2 && segs[1] === 'repos') {
          if (method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' });
          return sendRepos();
        }
        if (segs.length >= 2 && segs[1] === 'admin') {
          const adminSubpath = segs.slice(2).join('/');
          return await handleAdminRequest(adminSubpath, firstSeg);
        }
      }

      // 3. Unified repository dispatcher
      if (method !== 'GET' && method !== 'POST') {
        return sendJson(res, 405, { ok: false, error: 'method not allowed' });
      }
      const split = settings.splitRepoAndSuffix(pathname);
      if (!split) return sendJson(res, 404, { ok: false, error: 'not found' });

      const { repoPath, owner, repo, suffix } = split;
      if (!settings.isRepoAllowed(owner, repo)) {
        return sendJson(res, 403, { ok: false, error: `repo not allowed: ${owner}/${repo}` });
      }
      const repoBaseUrl = `${base}/${repoPath}`;

      if (suffix === 'info/refs' || suffix === 'git-upload-pack' || suffix === 'git-receive-pack') {
        return await handleGitSmartHttp(req, res, urlObj, settings, owner, repo, repoPath, suffix);
      }

      if (suffix === '' && method === 'GET') {
        const data = renderAgentLanding(settings, store, base, repoPath, owner, repo);
        if (wantsJson(req, urlObj)) return sendJson(res, 200, { ok: true, ...data });
        return sendText(res, 200, data.markdown, 'text/markdown; charset=utf-8');
      }

      if (suffix === 'todo' && method === 'GET') {
        const data = renderTodoPage(settings, store, base, repoPath, owner, repo);
        if (wantsJson(req, urlObj)) return sendJson(res, 200, { ok: true, ...data });
        return sendText(res, 200, data.content, 'text/markdown; charset=utf-8');
      }

      if (suffix === 'patches' && method === 'POST') {
        return await handlePatchSubmission(req, res, urlObj, owner, repo, repoBaseUrl);
      }

      if (suffix === 'prs' && method === 'GET') {
        const lim = parseIntParam(urlObj, 'limit', { defaultVal: 30, min: 1, max: 100 });
        if (!lim.ok) return sendJson(res, 400, { ok: false, detail: lim.error });
        try {
          const prs = await gh.listPrs(owner, repo, {
            state: urlObj.searchParams.get('state') || 'open',
            nickname: urlObj.searchParams.get('nickname') || null,
            baseBranch: urlObj.searchParams.get('base_branch') || null,
            limit: lim.value,
          });
          return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, prs });
        } catch (err) {
          return sendJson(res, 502, { ok: false, error: err.message });
        }
      }

      let m = PR_CI_RE.exec(suffix);
      if (m && method === 'GET') {
        const prNumber = Number.parseInt(m[1], 10);
        try {
          const status = await gh.getPrCiStatus(owner, repo, prNumber, { repoBaseUrl });
          return sendJson(res, 200, status);
        } catch (err) {
          const code = err instanceof GitHubAPIError && err.statusCode === 404 ? 404 : 502;
          return sendJson(res, code, { ok: false, error: err.message });
        }
      }

      m = PR_LOGS_RE.exec(suffix);
      if (m && method === 'GET') {
        const prNumber = Number.parseInt(m[1], 10);
        const tail = parseIntParam(urlObj, 'tail', { defaultVal: 200, min: 0, max: 10000 });
        if (!tail.ok) return sendJson(res, 400, { ok: false, detail: tail.error });
        const includeAll = ['1', 'true', 'yes'].includes((urlObj.searchParams.get('all') || '').toLowerCase());
        try {
          const data = await gh.getPrLogs(owner, repo, prNumber, { tail: tail.value, includeAll });
          if (wantsJson(req, urlObj)) return sendJson(res, 200, data);
          return sendText(res, 200, formatLogsAsText(data), 'text/plain; charset=utf-8');
        } catch (err) {
          const code = err instanceof GitHubAPIError && err.statusCode === 404 ? 404 : 502;
          return sendJson(res, code, { ok: false, error: err.message });
        }
      }

      m = JOB_LOGS_RE.exec(suffix);
      if (m && method === 'GET') {
        const jobId = Number.parseInt(m[1], 10);
        const tail = parseIntParam(urlObj, 'tail', { defaultVal: 200, min: 0, max: 10000 });
        if (!tail.ok) return sendJson(res, 400, { ok: false, detail: tail.error });
        try {
          const logText = await gh.getJobLogs(owner, repo, jobId, { tail: tail.value });
          if (wantsJson(req, urlObj)) return sendJson(res, 200, { ok: true, repo: `${owner}/${repo}`, job_id: jobId, log: logText });
          return sendText(res, 200, logText, 'text/plain; charset=utf-8');
        } catch (err) {
          const code = err instanceof GitHubAPIError && err.statusCode === 404 ? 404 : 502;
          return sendJson(res, code, { ok: false, error: err.message });
        }
      }

      return sendJson(res, 404, { ok: false, error: `unknown endpoint: ${pathname}` });
    } catch (err) {
      console.error('[git-gateway] unhandled error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: 'internal server error' });
      }
    }
  };
}

function createGatewayServer(settings) {
  const server = http.createServer(createGatewayHandler(settings));
  server.headersTimeout = 15000;
  server.requestTimeout = 600000;
  return server;
}

module.exports = {
  createGatewayHandler,
  createGatewayServer,
  inferBaseUrl,
  isValidHostHeader,
  getClientIp,
  VERSION,
};
