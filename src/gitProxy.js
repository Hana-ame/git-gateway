// src/gitProxy.js — Read-only Git Smart-HTTP clone/fetch proxy (strictly blocks git-receive-pack)
'use strict';

const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { isValidRepoSegment } = require('./config');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', 'content-length', 'authorization', 'cookie', 'set-cookie',
]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;

function upstreamAuthHeader(settings) {
  const tok = settings.resolveGithubToken();
  if (!tok) return '';
  return 'Basic ' + Buffer.from(`x-access-token:${tok}`, 'utf-8').toString('base64');
}

function readBoundedBody(req, maxBytes, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const cl = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(cl) && cl > maxBytes) {
      req.pause();
      req.resume();
      return resolve(null);
    }

    const chunks = [];
    let total = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        req.pause();
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };

    const onError = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('request body aborted by client'));
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      reject(new Error('request closed before body completed'));
    };

    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try { req.destroy(); } catch { /* ignore */ }
        reject(new Error(`request body read timeout after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

function validateGitRedirectTarget(location, currentUrl, settings) {
  let target;
  let webBase;
  try {
    target = new URL(location, currentUrl);
    webBase = new URL(settings.githubWebBase);
  } catch {
    return { ok: false, status: 502, error: 'invalid upstream redirect URL' };
  }

  if (target.origin !== webBase.origin) {
    return { ok: false, status: 502, error: 'upstream redirect to untrusted origin blocked' };
  }

  const basePath = webBase.pathname.replace(/\/+$/, '');
  let relPath = target.pathname;
  if (basePath && relPath.startsWith(basePath + '/')) {
    relPath = relPath.slice(basePath.length);
  }
  const parts = relPath.replace(/^\/+/, '').split('/');
  if (parts.length < 2) {
    return { ok: false, status: 502, error: 'upstream redirect path missing owner/repo' };
  }

  let newOwner;
  let newRepo;
  try {
    newOwner = decodeURIComponent(parts[0]);
    newRepo = decodeURIComponent(parts[1]);
  } catch {
    return { ok: false, status: 502, error: 'invalid encoding in upstream redirect path' };
  }
  if (newRepo.endsWith('.git')) newRepo = newRepo.slice(0, -4);

  if (!isValidRepoSegment(newOwner) || !isValidRepoSegment(newRepo)) {
    return { ok: false, status: 502, error: 'invalid owner/repo in upstream redirect' };
  }

  if (!settings.isRepoAllowed(newOwner, newRepo)) {
    return { ok: false, status: 403, error: `redirect target repo not allowed: ${newOwner}/${newRepo}` };
  }

  const tailPath = parts.slice(2).join('/');
  const isReadOnlyGitTail =
    tailPath === 'info/refs' ||
    tailPath === 'git-upload-pack' ||
    tailPath === 'HEAD';
  if (!isReadOnlyGitTail) {
    return { ok: false, status: 502, error: 'upstream redirect path is not a read-only git endpoint' };
  }
  if (tailPath === 'info/refs') {
    const redirServices = target.searchParams.getAll('service');
    if (redirServices.length !== 1 || redirServices[0] !== 'git-upload-pack') {
      return { ok: false, status: 403, error: 'upstream redirect must use service=git-upload-pack' };
    }
  }

  return { ok: true, url: target.toString() };
}

async function handleGitSmartHttp(req, res, urlObj, settings, owner, repo, repoPath, servicePath) {
  const services = urlObj.searchParams.getAll('service');
  if (servicePath === 'git-receive-pack' || services.includes('git-receive-pack')) {
    return sendJson(res, 403, {
      ok: false,
      error: 'direct git push is disabled on this read-only clone proxy',
      hint: `Submit your changes as a patch via POST /${repoPath}/patches?nickname=<your_nick>&base_branch=<branch>`,
    });
  }

  const encOwner = encodeURIComponent(owner);
  const encRepo = encodeURIComponent(repo);

  let upstreamUrl;
  if (servicePath === 'info/refs') {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: 'info/refs only allows GET' });
    }
    // Strict whitelist against HTTP Parameter Pollution (?service=git-receive-pack&service=git-upload-pack)
    if (services.length !== 1 || services[0] !== 'git-upload-pack') {
      return sendJson(res, 403, {
        ok: false,
        error: 'only service=git-upload-pack is allowed on this read-only clone proxy',
      });
    }
    upstreamUrl = `${settings.githubWebBase}/${encOwner}/${encRepo}.git/info/refs?service=git-upload-pack`;
  } else if (servicePath === 'git-upload-pack') {
    if (req.method !== 'POST') {
      return sendJson(res, 405, { ok: false, error: 'git-upload-pack only allows POST' });
    }
    upstreamUrl = `${settings.githubWebBase}/${encOwner}/${encRepo}.git/git-upload-pack`;
  } else {
    return sendJson(res, 404, { ok: false, error: 'unsupported git endpoint' });
  }

  const fwdHeaders = {};
  for (const [k, v] of Object.entries(req.headers)) {
    if (!HOP_BY_HOP.has(k.toLowerCase()) && v !== undefined) {
      fwdHeaders[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
  }
  if (!fwdHeaders['user-agent'] && !fwdHeaders['User-Agent']) {
    fwdHeaders['User-Agent'] = 'git/2.39.0';
  }
  const auth = upstreamAuthHeader(settings);
  if (auth) fwdHeaders['Authorization'] = auth;

  let body = undefined;
  if (req.method === 'POST') {
    const buf = await readBoundedBody(req, settings.maxGitProxyBodyBytes);
    if (buf === null) {
      return sendJson(
        res,
        413,
        {
          ok: false,
          error: `git-upload-pack request body exceeds limit (${settings.maxGitProxyBodyBytes} bytes)`,
        },
        { Connection: 'close' }
      );
    }
    body = buf;
  }

  const timeoutMs = Math.max(5000, (settings.gitTimeoutSeconds || 120) * 1000);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const onClientClose = () => {
    if (!res.writableEnded) ctrl.abort();
  };
  res.on('close', onClientClose);

  try {
    let currentUrl = upstreamUrl;
    let upstreamResp;

    for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
      try {
        upstreamResp = await fetch(currentUrl, {
          method: req.method,
          headers: fwdHeaders,
          body,
          redirect: 'manual',
          signal: ctrl.signal,
        });
      } catch (err) {
        if (!res.headersSent) {
          return sendJson(res, 502, { ok: false, error: `upstream git clone proxy error: ${err.message}` });
        }
        return;
      }

      if (!REDIRECT_STATUSES.has(upstreamResp.status)) {
        break;
      }

      const location = upstreamResp.headers.get('location');
      try { await upstreamResp.body?.cancel(); } catch { /* ignore */ }

      if (!location || hops === MAX_REDIRECTS) {
        return sendJson(res, 502, { ok: false, error: 'upstream git redirect limit exceeded or missing location' });
      }

      const checked = validateGitRedirectTarget(location, currentUrl, settings);
      if (!checked.ok) {
        return sendJson(res, checked.status, { ok: false, error: checked.error });
      }
      currentUrl = checked.url;
    }

    const respHeaders = {};
    for (const [k, v] of upstreamResp.headers.entries()) {
      const lower = k.toLowerCase();
      // Node fetch auto-decompresses gzip responses, so skip content-encoding to avoid double decode
      if (!HOP_BY_HOP.has(lower) && lower !== 'content-encoding') {
        respHeaders[k] = v;
      }
    }
    res.writeHead(upstreamResp.status, respHeaders);
    if (upstreamResp.body) {
      const nodeStream = Readable.fromWeb(upstreamResp.body);
      try {
        await pipeline(nodeStream, res);
      } catch (err) {
        if (!res.destroyed) res.destroy(err);
      }
    } else {
      res.end();
    }
  } finally {
    clearTimeout(timer);
    res.off('close', onClientClose);
  }
}

module.exports = { handleGitSmartHttp, readBoundedBody, validateGitRedirectTarget };
