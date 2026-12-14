// src/githubClient.js — Zero-dependency GitHub REST API v3 client using native fetch
'use strict';

const net = require('net');

const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g;
const FAILURE_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const SUCCESS_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);
const MAX_PR_LOG_JOBS = 10;
const MAX_PR_LOG_TOTAL_BYTES = 4 * 1024 * 1024;
const CI_CACHE_TTL_MS = 15_000;
const CI_CACHE_MAX_ENTRIES = 256;

class GitHubAPIError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
    this.message = message;
  }
}

function stripAnsi(text) {
  return String(text || '').replace(ANSI_ESCAPE_RE, '');
}

function redactLogSecrets(text) {
  if (!text) return '';
  let out = String(text);
  // PEM private keys
  out = out.replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]');
  // GitHub tokens (ghp_, gho_, ghu_, ghs_, ghr_, github_pat_)
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED_GH_TOKEN]');
  // AWS Access Key IDs
  out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]');
  // Authorization Bearer / Basic headers & x-access-token URLs
  out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1[REDACTED_TOKEN]');
  out = out.replace(/\b(Basic\s+)[A-Za-z0-9+/=]{12,}/gi, '$1[REDACTED_BASIC_AUTH]');
  out = out.replace(/(x-access-token:)[^@\s'"]+/gi, '$1[REDACTED_TOKEN]');
  return out;
}

function tailLines(text, maxLines) {
  if (!maxLines || maxLines <= 0) return text;
  const lines = String(text || '').split(/\r?\n/);
  if (lines.length <= maxLines) return text;
  const omitted = lines.length - maxLines;
  return `... (${omitted} earlier lines omitted; pass ?tail=0 for full log) ...\n` + lines.slice(-maxLines).join('\n');
}

function bigIntToIpv4(n) {
  return `${(n >> 24n) & 0xffn}.${(n >> 16n) & 0xffn}.${(n >> 8n) & 0xffn}.${n & 0xffn}`;
}

function parseIpv6ToBigInt(raw) {
  let work = String(raw || '').split('%')[0];
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.slice(lastColon + 1).includes('.')) {
    const parts = work.slice(lastColon + 1).split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return null;
  if (halves.length === 2 && missing < 0) return null;
  const groups = halves.length === 2 ? [...left, ...Array(missing).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  let val = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    val = (val << 16n) | BigInt(parseInt(g, 16));
  }
  return val;
}

// 私网/保留前缀表，用 [网络地址, 前缀长度] 表达。
// 这些边界天生不齐（/7、/10、/8、/48），也都不与 /64 对齐 —— ULA 横跨 512 个 /64、
// link-local 横跨 64 个，所以不能统一按 /64 归类，必须带长度比较。
const V6_BLOCKS = [
  ['fc00::', 7], // ULA
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
  ['64:ff9b:1::', 48], // NAT64 local-use (RFC 8215)，只在站点内可路由
].map(([cidr, len]) => [parseIpv6ToBigInt(cidr), BigInt(len)]);

function v6InReservedBlocks(v6) {
  return V6_BLOCKS.some(([net, len]) => v6 >> (128n - len) === net >> (128n - len));
}

function isPrivateOrMetadataHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return true;
  }
  const ipVer = net.isIP(host);
  if (ipVer === 4) {
    const parts = host.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
    return false;
  }
  if (ipVer === 6) {
    const v6 = parseIpv6ToBigInt(host);
    if (v6 === null) return true;
    if (v6 === 0n || v6 === 1n) return true; // :: / ::1
    // ::ffff:0:0/96 (IPv4-mapped, including hex-normalized ::ffff:7f00:1) & ::/96 (IPv4-compatible)
    if ((v6 >> 32n) === 0xffffn || (v6 >> 32n) === 0n) {
      return isPrivateOrMetadataHost(bigIntToIpv4(v6 & 0xffffffffn));
    }
    // 64:ff9b::/96 (NAT64 well-known prefix)
    if ((v6 >> 32n) === 0x0064ff9b0000000000000000n) {
      return isPrivateOrMetadataHost(bigIntToIpv4(v6 & 0xffffffffn));
    }
    // 2002::/16 (6to4 embedding IPv4 in bits 16..47)
    if ((v6 >> 112n) === 0x2002n) {
      return isPrivateOrMetadataHost(bigIntToIpv4((v6 >> 80n) & 0xffffffffn));
    }
    if (v6InReservedBlocks(v6)) return true;
    // ::/64 整个落在 IANA 保留段（loopback、未分配、IPv4-compatible/mapped/translated、
    // discard-only），没有一条全球可路由。上面已按语义拆过的内嵌形式不会走到这里，
    // 剩下来的都是识别不了的写法（如 IPv4-translated ::ffff:0:0:0/96），一律 fail-closed。
    if (v6 >> 64n === 0n) return true;
    return false;
  }
  return false;
}

function isAllowedLogRedirectUrl(rawLocation, githubApiBase) {
  let target;
  let apiBase;
  try {
    target = new URL(rawLocation);
    apiBase = new URL(githubApiBase);
  } catch {
    return false;
  }

  const targetHost = target.hostname.toLowerCase();
  const apiHost = apiBase.hostname.toLowerCase();

  // Allow local test loopback ONLY when githubApiBase itself is on 127.0.0.1
  if (target.protocol === 'http:') {
    return (
      targetHost === '127.0.0.1' &&
      apiHost === '127.0.0.1' &&
      target.origin === apiBase.origin
    );
  }

  if (target.protocol !== 'https:') return false;

  // Allow same-origin with githubApiBase (unless private/metadata when apiBase is not loopback)
  if (target.origin === apiBase.origin) {
    if (targetHost === '127.0.0.1') return true;
    return !isPrivateOrMetadataHost(targetHost);
  }

  // Reject any private, loopback, or metadata IP/host
  if (isPrivateOrMetadataHost(targetHost)) return false;

  // Must match trusted GitHub log storage domains
  if (
    targetHost.endsWith('.blob.core.windows.net') ||
    targetHost.endsWith('.githubusercontent.com')
  ) {
    return true;
  }

  return false;
}

function repoApiPrefix(owner, repo) {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

class GitHubClient {
  constructor(settings) {
    this.settings = settings;
  }

  _headers() {
    const headers = {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'git-gateway/3.0-node',
    };
    const tok = this.settings.resolveGithubToken();
    if (tok) headers.Authorization = `Bearer ${tok}`;
    return headers;
  }

  async _request(method, apiPath, { params = null, jsonBody = null, timeoutMs = 30000 } = {}) {
    const url = new URL(`${this.settings.githubApiBase}${apiPath}`);
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
      }
    }
    const headers = this._headers();
    let body;
    if (jsonBody !== null) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(jsonBody);
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let resp;
    let text = '';
    try {
      resp = await fetch(url.toString(), {
        method,
        headers,
        body,
        redirect: 'manual',
        signal: ctrl.signal,
      });

      if (resp.status >= 300 && resp.status < 400) {
        // Consume/cancel body before throwing
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        throw new GitHubAPIError(502, `Unexpected GitHub API redirect (${resp.status})`);
      }

      text = await resp.text();
    } catch (err) {
      if (err instanceof GitHubAPIError) throw err;
      throw new GitHubAPIError(502, `GitHub network error: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 400) {
      let detail = text.slice(0, 500);
      try {
        const payload = JSON.parse(text);
        if (payload && typeof payload === 'object' && payload.message) {
          detail = String(payload.message);
          if (payload.errors) detail += ` (${JSON.stringify(payload.errors)})`;
        }
      } catch {
        // keep raw snippet
      }
      throw new GitHubAPIError(resp.status, detail);
    }

    return {
      status: resp.status,
      headers: resp.headers,
      text: async () => text,
      json: async () => JSON.parse(text),
    };
  }

  async _findOpenPr(owner, repo, headBranch, baseBranch) {
    const resp = await this._request('GET', `${repoApiPrefix(owner, repo)}/pulls`, {
      params: { state: 'open', head: `${owner}:${headBranch}`, base: baseBranch, per_page: 5 },
    });
    const prs = await resp.json();
    if (Array.isArray(prs) && prs.length > 0) {
      return { number: Number(prs[0].number), url: String(prs[0].html_url || '') };
    }
    return null;
  }

  async ensurePr(owner, repo, { headBranch, baseBranch, title, body }) {
    const found = await this._findOpenPr(owner, repo, headBranch, baseBranch);
    if (found) return { prNumber: found.number, prUrl: found.url, reused: true };

    try {
      const created = await this._request('POST', `${repoApiPrefix(owner, repo)}/pulls`, {
        jsonBody: { title, head: headBranch, base: baseBranch, body },
      });
      const pr = await created.json();
      return { prNumber: Number(pr.number), prUrl: String(pr.html_url || ''), reused: false };
    } catch (err) {
      if (err instanceof GitHubAPIError && err.statusCode === 422) {
        const retry = await this._findOpenPr(owner, repo, headBranch, baseBranch);
        if (retry) return { prNumber: retry.number, prUrl: retry.url, reused: true };
      }
      throw err;
    }
  }

  async listPrs(owner, repo, { state = 'open', nickname = null, baseBranch = null, limit = 30 } = {}) {
    const capped = Math.max(1, Math.min(limit, 100));
    const nickPrefix = nickname ? `${nickname}/` : null;
    const results = [];
    const maxPages = nickPrefix ? 5 : 1;
    const perPage = nickPrefix ? 100 : capped;

    for (let page = 1; page <= maxPages; page++) {
      const resp = await this._request('GET', `${repoApiPrefix(owner, repo)}/pulls`, {
        params: { state, per_page: perPage, page, base: baseBranch || undefined },
      });
      const items = await resp.json();
      if (!Array.isArray(items) || items.length === 0) break;

      for (const pr of items) {
        const headRef = String((pr.head && pr.head.ref) || '');
        if (nickPrefix && !headRef.startsWith(nickPrefix)) continue;
        results.push({
          number: pr.number,
          title: pr.title,
          state: pr.state,
          head_branch: headRef,
          base_branch: pr.base ? pr.base.ref : null,
          head_sha: pr.head ? pr.head.sha : null,
          html_url: pr.html_url,
          url: pr.html_url,
          updated_at: pr.updated_at,
        });
        if (results.length >= capped) return results;
      }
      if (items.length < perPage) break;
    }
    return results;
  }

  async getPr(owner, repo, prNumber) {
    const resp = await this._request('GET', `${repoApiPrefix(owner, repo)}/pulls/${encodeURIComponent(String(prNumber))}`);
    return resp.json();
  }

  async getCommitCheckRuns(owner, repo, sha) {
    const resp = await this._request('GET', `${repoApiPrefix(owner, repo)}/commits/${encodeURIComponent(String(sha))}/check-runs`, {
      params: { per_page: 100 },
    });
    const data = await resp.json();
    return Array.isArray(data && data.check_runs) ? data.check_runs : [];
  }

  static _selectLatestWorkflowRuns(workflowRuns) {
    const latestByWf = new Map();
    for (const run of workflowRuns || []) {
      const key = run.workflow_id || run.name || run.id;
      const rank = [Number(run.run_number || 0), Number(run.run_attempt || 0), Number(run.id || 0)];
      const prev = latestByWf.get(key);
      if (!prev) {
        latestByWf.set(key, { run, rank });
      } else {
        const pr = prev.rank;
        const newer = rank[0] > pr[0] || (rank[0] === pr[0] && (rank[1] > pr[1] || (rank[1] === pr[1] && rank[2] >= pr[2])));
        if (newer) latestByWf.set(key, { run, rank });
      }
    }
    return Array.from(latestByWf.values()).map((x) => x.run);
  }

  async getWorkflowJobsForSha(owner, repo, sha) {
    const runsResp = await this._request('GET', `${repoApiPrefix(owner, repo)}/actions/runs`, {
      params: { head_sha: sha, per_page: 30 },
    });
    const runsData = await runsResp.json();
    const latestRuns = GitHubClient._selectLatestWorkflowRuns(runsData && runsData.workflow_runs);

    const allJobs = [];
    for (const run of latestRuns) {
      if (!run.id) continue;
      const jobsResp = await this._request('GET', `${repoApiPrefix(owner, repo)}/actions/runs/${encodeURIComponent(String(run.id))}/jobs`, {
        params: { per_page: 100 },
      });
      const jobsData = await jobsResp.json();
      for (const job of (jobsData && jobsData.jobs) || []) {
        allJobs.push({ ...job, _workflow_name: run.name });
      }
    }
    return allJobs;
  }

  async _downloadBoundedText(url, headers, maxBytes, timeoutMs = 45000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const resp = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal: ctrl.signal });

      if ([301, 302, 303, 307, 308].includes(resp.status)) {
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        return { status: resp.status, text: '', location: resp.headers.get('location') };
      }

      const chunks = [];
      let total = 0;
      let truncated = false;
      if (resp.body) {
        for await (const chunk of resp.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          const remaining = maxBytes - total;
          if (remaining <= 0) {
            truncated = true;
            break;
          }
          if (buf.length > remaining) {
            chunks.push(buf.subarray(0, remaining));
            total += remaining;
            truncated = true;
            break;
          }
          chunks.push(buf);
          total += buf.length;
        }
      }
      let text = Buffer.concat(chunks).toString('utf-8');
      if (truncated) text += `\n... (log truncated at ${maxBytes} bytes limit) ...\n`;
      return { status: resp.status, text, location: null };
    } catch (err) {
      if (err instanceof GitHubAPIError) throw err;
      throw new GitHubAPIError(502, `GitHub log fetch network error: ${err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async getJobLogs(owner, repo, jobId, { tail = 200 } = {}) {
    const url = `${this.settings.githubApiBase}${repoApiPrefix(owner, repo)}/actions/jobs/${encodeURIComponent(String(jobId))}/logs`;
    const maxBytes = this.settings.maxLogBytes;
    let { status, text, location } = await this._downloadBoundedText(url, this._headers(), maxBytes);
    if ([301, 302, 303, 307, 308].includes(status)) {
      if (!location) throw new GitHubAPIError(502, 'missing redirect location for job logs');
      if (!isAllowedLogRedirectUrl(location, this.settings.githubApiBase)) {
        throw new GitHubAPIError(502, 'blocked untrusted redirect location for job logs');
      }
      // Never forward GitHub Authorization token to external pre-signed blob URLs
      ({ status, text } = await this._downloadBoundedText(location, { 'User-Agent': 'git-gateway/3.0-node' }, maxBytes));
    }
    if (status >= 400) throw new GitHubAPIError(status, text.slice(0, 400));
    return redactLogSecrets(tailLines(stripAnsi(text), tail));
  }

  async getPrCiStatus(owner, repo, prNumber, { repoBaseUrl, bypassCache = false } = {}) {
    if (!this._ciCache) this._ciCache = new Map();
    const cacheKey = `${owner}/${repo}#${prNumber}@${repoBaseUrl || ''}`;
    const now = Date.now();
    if (!bypassCache) {
      const hit = this._ciCache.get(cacheKey);
      if (hit && now - hit.ts < CI_CACHE_TTL_MS) {
        return hit.value;
      }
    }
    const result = await this._fetchPrCiStatusUncached(owner, repo, prNumber, { repoBaseUrl });
    if (this._ciCache.size >= CI_CACHE_MAX_ENTRIES) {
      const oldest = this._ciCache.keys().next().value;
      if (oldest !== undefined) this._ciCache.delete(oldest);
    }
    this._ciCache.set(cacheKey, { ts: now, value: result });
    return result;
  }

  async _fetchPrCiStatusUncached(owner, repo, prNumber, { repoBaseUrl }) {
    const pr = await this.getPr(owner, repo, prNumber);
    const head = pr.head || {};
    const base = pr.base || {};
    const headSha = String(head.sha || '');

    const checkRunsRaw = headSha ? await this.getCommitCheckRuns(owner, repo, headSha) : [];
    let jobsRaw = [];
    if (headSha) {
      try {
        jobsRaw = await this.getWorkflowJobsForSha(owner, repo, headSha);
      } catch {
        jobsRaw = [];
      }
    }

    let passed = 0;
    let failed = 0;
    let pending = 0;
    const checkRuns = [];
    for (const cr of checkRunsRaw) {
      const status = String(cr.status || '');
      const conclusion = cr.conclusion || null;
      if (status !== 'completed') pending++;
      else if (FAILURE_CONCLUSIONS.has(conclusion)) failed++;
      else if (SUCCESS_CONCLUSIONS.has(conclusion)) passed++;
      else pending++;
      checkRuns.push({
        id: cr.id,
        name: cr.name,
        status,
        conclusion,
        details_url: cr.details_url || cr.html_url,
      });
    }

    const failedJobs = [];
    for (const job of jobsRaw) {
      if (FAILURE_CONCLUSIONS.has(job.conclusion)) {
        const jid = Number(job.id);
        failedJobs.push({
          job_id: jid,
          name: String(job.name || `job-${jid}`),
          status: String(job.status || 'completed'),
          conclusion: String(job.conclusion),
          html_url: job.html_url || null,
          failed_steps: (job.steps || [])
            .filter((s) => FAILURE_CONCLUSIONS.has(s.conclusion))
            .map((s) => String(s.name)),
          logs_url: `${repoBaseUrl}/actions/jobs/${jid}/logs`,
        });
      }
    }

    let overall = 'none';
    if (failed > 0 || failedJobs.length > 0) overall = 'failed';
    else if (pending > 0) overall = 'running';
    else if (passed > 0) overall = 'passed';

    const logsUrl = `${repoBaseUrl}/prs/${prNumber}/logs`;
    const hints = {
      passed: 'All CI/CD checks passed. Your PR is ready for maintainer review.',
      failed: `CI/CD failed. Fetch error logs via GET ${logsUrl} , fix locally, and resubmit a patch.`,
      running: 'CI/CD checks are still running. Poll this endpoint again in 15-30 seconds.',
      none: 'No CI/CD check runs reported yet. Wait a few seconds and poll again.',
    };

    return {
      ok: true,
      repo: `${owner}/${repo}`,
      pr_number: prNumber,
      title: String(pr.title || ''),
      state: String(pr.state || ''),
      head_branch: String(head.ref || ''),
      base_branch: String(base.ref || ''),
      head_sha: headSha,
      pr_url: String(pr.html_url || ''),
      mergeable: pr.mergeable ?? null,
      status: overall,
      overall_status: overall,
      passed_count: passed,
      failed_count: failed,
      pending_count: pending,
      check_runs: checkRuns,
      failed_jobs: failedJobs,
      logs_url: logsUrl,
      hint: hints[overall],
    };
  }

  async getPrLogs(
    owner,
    repo,
    prNumber,
    { tail = 200, includeAll = false, maxJobs = MAX_PR_LOG_JOBS, maxTotalBytes = MAX_PR_LOG_TOTAL_BYTES } = {}
  ) {
    const pr = await this.getPr(owner, repo, prNumber);
    const headSha = String((pr.head && pr.head.sha) || '');
    if (!headSha) throw new GitHubAPIError(404, `PR #${prNumber} has no head commit SHA`);

    const jobs = await this.getWorkflowJobsForSha(owner, repo, headSha);
    const targetJobs = includeAll ? jobs : jobs.filter((j) => FAILURE_CONCLUSIONS.has(j.conclusion));
    const cappedJobs = targetJobs.slice(0, Math.max(1, maxJobs));
    let truncated = targetJobs.length > cappedJobs.length;
    let totalBytes = 0;

    const entries = [];
    for (const job of cappedJobs) {
      if (totalBytes >= maxTotalBytes) {
        truncated = true;
        break;
      }
      const jid = Number(job.id);
      const failedSteps = (job.steps || [])
        .filter((s) => FAILURE_CONCLUSIONS.has(s.conclusion))
        .map((s) => String(s.name));
      let logText;
      try {
        logText = await this.getJobLogs(owner, repo, jid, { tail });
      } catch (err) {
        logText = `(unable to fetch log for job ${jid}: ${err.message})`;
      }
      const logBuf = Buffer.from(String(logText || ''), 'utf-8');
      const remaining = maxTotalBytes - totalBytes;
      if (logBuf.length > remaining) {
        logText = logBuf.subarray(0, remaining).toString('utf-8') +
          `\n... (PR logs truncated at ${maxTotalBytes} bytes total limit) ...\n`;
        totalBytes = maxTotalBytes;
        truncated = true;
      } else {
        totalBytes += logBuf.length;
      }
      entries.push({
        job_id: jid,
        name: job.name,
        workflow: job._workflow_name,
        status: job.status,
        conclusion: job.conclusion,
        failed_steps: failedSteps,
        log: logText,
      });
      if (truncated && totalBytes >= maxTotalBytes) break;
    }

    return {
      ok: true,
      repo: `${owner}/${repo}`,
      pr_number: prNumber,
      head_sha: headSha,
      job_count: entries.length,
      total_jobs_matched: targetJobs.length,
      truncated,
      jobs: entries,
    };
  }
}

module.exports = {
  redactLogSecrets,
  GitHubClient,
  GitHubAPIError,
  stripAnsi,
  tailLines,
  isAllowedLogRedirectUrl,
  isPrivateOrMetadataHost,
  // 供 app.js 的可信代理 CIDR 匹配复用同一份 IPv6 展开逻辑
  parseIpv6ToBigInt,
};
