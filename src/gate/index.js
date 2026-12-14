// src/gate/index.js — Decoupled access-control & lockout gate for git-gateway
// Controlled by a single top-level switch: `GITGW_NO_AUTH=true` installs a Noop gate.
'use strict';

const net = require('net');
const { normalizeIp, ipMatchesTrusted } = require('./trustedIp');
const { safeTokenEqual } = require('./patchAuth');

function createAuthLockoutGuard() {
  const records = new Map();
  const MAX_ENTRIES = 10000;
  function prune(now) {
    if (records.size < MAX_ENTRIES) return;
    for (const [k, rec] of records.entries()) {
      if (rec.lockedUntil <= now && now - rec.lastFailAt > 30 * 60 * 1000) records.delete(k);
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
      const failures = prev && now - prev.lastFailAt <= 30 * 60 * 1000 ? prev.failures + 1 : 1;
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

function parseIpLiteral(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw || raw.length > 64) return null;
  const bare = raw.startsWith('[') && raw.endsWith(']') ? raw.slice(1, -1) : raw;
  if (net.isIP(bare) === 0) return null;
  return normalizeIp(bare);
}

function getClientIp(req, settingsOrTrust) {
  const socketIp = normalizeIp(req.socket?.remoteAddress || 'unknown');
  const trustProxy = typeof settingsOrTrust === 'boolean' ? settingsOrTrust : Boolean(settingsOrTrust?.trustProxyHeaders);
  const trustXRealIp = typeof settingsOrTrust === 'object' ? Boolean(settingsOrTrust?.trustXRealIp) : false;
  const trustCfConnectingIp = typeof settingsOrTrust === 'object' ? Boolean(settingsOrTrust?.trustCfConnectingIp) : false;
  const hops = typeof settingsOrTrust === 'object' && Number.isInteger(settingsOrTrust?.trustProxyHops)
    ? Math.max(0, settingsOrTrust.trustProxyHops)
    : (trustProxy ? 1 : 0);
  const trustedProxies = typeof settingsOrTrust === 'object' && Array.isArray(settingsOrTrust?.trustedProxies)
    ? settingsOrTrust.trustedProxies
    : ['172.16.0.0/12'];

  if (trustProxy && hops > 0 && ipMatchesTrusted(socketIp, trustedProxies)) {
    if (trustCfConnectingIp) {
      const fromCfHeader = parseIpLiteral(req.headers['cf-connecting-ip']);
      if (fromCfHeader) return fromCfHeader;
    }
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
    return { ok: true, mode: 'no_auth', headers: {} };
  }
  if (!settings.adminToken) {
    return { ok: false, status: 503, headers: {}, error: 'GITGW_ADMIN_TOKEN is not configured on the server' };
  }
  const ip = getClientIp(req, settings);
  if (adminGuard) {
    const lock = adminGuard.checkLocked(ip);
    if (lock.locked) {
      return {
        ok: false,
        status: 429,
        retryAfterSec: lock.retryAfterSec,
        headers: { 'Retry-After': String(lock.retryAfterSec) },
        error: `too many failed admin attempts; retry after ${lock.retryAfterSec}s`,
      };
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
        return {
          ok: false,
          status: 429,
          retryAfterSec: fail.retryAfterSec,
          headers: { 'Retry-After': String(fail.retryAfterSec) },
          error: `too many failed admin attempts; retry after ${fail.retryAfterSec}s`,
        };
      }
    }
    return { ok: false, status: 401, headers: {}, error: 'invalid admin token' };
  }
  if (adminGuard) adminGuard.recordSuccess(ip);
  return { ok: true, mode: 'admin', headers: {} };
}

/**
 * Creates a standalone gate instance decoupled from core routing.
 * When `settings.noAuth === true` (`GITGW_NO_AUTH=true`), returns a Noop gate
 * that bypasses all authentication, lockout, and credential checks cleanly.
 */

function bindPatchNickname(patchAuth, rawInput) {
  if (patchAuth.mode === 'key' && rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const providedNick = String(rawInput.nickname || '').trim();
    if (providedNick && providedNick.toLowerCase() !== patchAuth.nickname.toLowerCase()) {
      return {
        ok: false,
        status: 403,
        error: 'nickname mismatch',
        detail: `nickname '${providedNick}' does not match key owner '${patchAuth.nickname}'`,
      };
    }
    rawInput.nickname = patchAuth.nickname;
  }
  return { ok: true };
}

function isTrustedProxyRequest(req, settings) {
  const socketIp = normalizeIp(req.socket?.remoteAddress || 'unknown');
  const hops = Number.isInteger(settings.trustProxyHops)
    ? Math.max(0, settings.trustProxyHops)
    : (settings.trustProxyHeaders ? 1 : 0);
  return Boolean(settings.trustProxyHeaders && hops > 0 && ipMatchesTrusted(socketIp, settings.trustedProxies));
}

function createGitGate(settings) {
  if (settings.noAuth) {
    return {
      enabled: false,
      noAuth: true,
      checkAdmin() {
        return { ok: true, mode: 'no_auth', headers: {} };
      },
      checkPatch() {
        return { ok: true, mode: 'no_auth', nickname: null, headers: {} };
      },
      bindPatchNickname() {
        return { ok: true };
      },
      isTrustedProxy(req) {
        return isTrustedProxyRequest(req, settings);
      },
      healthInfo() {
        return { no_auth: true, admin_token_configured: Boolean(settings.adminToken), patch_auth: settings.patchAuthInfo() };
      },
    };
  }

  const adminGuard = createAuthLockoutGuard();
  const patchAuthGuard = createAuthLockoutGuard();

  return {
    enabled: true,
    noAuth: false,
    checkAdmin(req) {
      return verifyAdmin(req, settings, adminGuard);
    },
    checkPatch(req, owner, repo) {
      const ip = getClientIp(req, settings);
      const patchAuthEnabled = settings.patchAuthInfo().enabled;
      if (patchAuthEnabled) {
        const lock = patchAuthGuard.checkLocked(ip);
        if (lock.locked) {
          return {
            ok: false,
            status: 429,
            retryAfterSec: lock.retryAfterSec,
            headers: { 'Retry-After': String(lock.retryAfterSec) },
            error: 'too many failed auth attempts',
            detail: `too many failed auth attempts; retry after ${lock.retryAfterSec}s`,
          };
        }
      }
      const patchAuth = settings.authenticatePatch(req, owner, repo);
      if (!patchAuth.ok) {
        if (patchAuth.status === 401) {
          const fail = patchAuthGuard.recordFailure(ip);
          if (fail.locked) {
            return {
              ok: false,
              status: 429,
              retryAfterSec: fail.retryAfterSec,
              headers: { 'Retry-After': String(fail.retryAfterSec) },
              error: 'too many failed auth attempts',
              detail: `too many failed auth attempts; retry after ${fail.retryAfterSec}s`,
            };
          }
        }
        return {
          ok: false,
          status: patchAuth.status,
          headers: {},
          error: patchAuth.error,
          detail: patchAuth.detail,
        };
      }
      if (patchAuthEnabled && patchAuth.mode !== 'open') {
        patchAuthGuard.recordSuccess(ip);
      }
      return { ...patchAuth, headers: {} };
    },
    bindPatchNickname,
    isTrustedProxy(req) {
      return isTrustedProxyRequest(req, settings);
    },
    healthInfo() {
      return { no_auth: false, admin_token_configured: Boolean(settings.adminToken), patch_auth: settings.patchAuthInfo() };
    },
  };
}

module.exports = {
  createAuthLockoutGuard,
  createGitGate,
  getClientIp,
  parseIpLiteral,
  verifyAdmin,
  bindPatchNickname,
  isTrustedProxyRequest,
};
