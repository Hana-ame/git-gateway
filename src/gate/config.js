// src/gate/config.js — Gate-only configuration & fail-closed startup validation for git-gateway
'use strict';

const path = require('path');
const { PatchKeyStore } = require('./patchAuth');
const { auditTrustedProxies } = require('./trustedIp');

function parseBoolEnv(name, defaultVal = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultVal;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function parseStrictBoolEnv(name, defaultVal = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultVal;
  const v = String(raw).trim();
  return v === 'true' || v === '1';
}

function parseIntEnv(name, defaultVal) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return defaultVal;
  const n = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(n) ? n : defaultVal;
}

function loadGitGateConfig(overrides = {}) {
  const noAuth = overrides.noAuth !== undefined ? Boolean(overrides.noAuth) : parseStrictBoolEnv('GITGW_NO_AUTH', false);
  const trustProxyHeaders = overrides.trustProxyHeaders ?? parseBoolEnv('GITGW_TRUST_PROXY', false);
  const defaultHops = trustProxyHeaders ? 1 : 0;
  const trustProxyHops = overrides.trustProxyHops ?? parseIntEnv('GITGW_TRUST_PROXY_HOPS', defaultHops);
  const rawTrustedProxies = overrides.trustedProxies ?? process.env.GITGW_TRUSTED_PROXIES ?? '172.16.0.0/12';
  const trustedProxies = Array.isArray(rawTrustedProxies)
    ? rawTrustedProxies
    : String(rawTrustedProxies).split(',').map((s) => s.trim()).filter(Boolean);
  const trustXRealIp = overrides.trustXRealIp ?? parseBoolEnv('GITGW_TRUST_X_REAL_IP', false);
  const trustCfConnectingIp = overrides.trustCfConnectingIp ?? parseBoolEnv('GITGW_TRUST_CF_CONNECTING_IP', false);
  const adminToken = overrides.adminToken ?? process.env.GITGW_ADMIN_TOKEN ?? '';
  const patchApiKey = overrides.patchApiKey !== undefined ? overrides.patchApiKey : (process.env.GITGW_PATCH_API_KEY || '');
  const patchKeysFile = overrides.patchKeysFile !== undefined
    ? (overrides.patchKeysFile ? path.resolve(overrides.patchKeysFile) : null)
    : (process.env.GITGW_PATCH_KEYS_FILE ? path.resolve(process.env.GITGW_PATCH_KEYS_FILE) : null);
  const patchKeys = overrides.patchKeys !== undefined ? overrides.patchKeys : (process.env.GITGW_PATCH_KEYS || '');
  const patchAuthRequired = overrides.patchAuthRequired ?? parseBoolEnv('GITGW_PATCH_AUTH_REQUIRED', false);
  const _patchKeyStore = new PatchKeyStore({
    keysFile: patchKeysFile,
    inlineKeys: patchKeys,
    sharedKey: patchApiKey,
    authRequired: patchAuthRequired,
  });

  return {
    noAuth,
    trustProxyHeaders,
    trustProxyHops,
    trustedProxies,
    trustXRealIp,
    trustCfConnectingIp,
    adminToken,
    patchApiKey,
    patchKeysFile,
    patchKeys,
    patchAuthRequired,
    _patchKeyStore,
  };
}

function validateGitGateStartup(settings) {
  const warnings = [];
  if (settings.noAuth) {
    warnings.push('WARN: [git-gateway] RUNNING IN EXPLICIT NO-AUTH MODE (CI/SELF-TEST ONLY)');
  } else {
    const tok = String(settings.adminToken || '').trim();
    if (!tok || tok.toLowerCase().startsWith('change-me-') || tok.length < 16) {
      throw new Error(
        'GITGW_ADMIN_TOKEN must be non-empty, must not start with "change-me-", and must be at least 16 characters long (or set GITGW_NO_AUTH=true for CI/self-test only)'
      );
    }
  }
  const audit = auditTrustedProxies(settings.trustedProxies);
  for (const bad of audit.invalid) {
    warnings.push(`WARN: [git-gateway] GITGW_TRUSTED_PROXIES 条目「${bad.rule}」不会生效：${bad.reason}`);
  }
  for (const wide of audit.open) {
    warnings.push(
      `WARN: [git-gateway] GITGW_TRUSTED_PROXIES 条目「${wide}」匹配所有对端：任何客户端都能伪造 ` +
        'CF-Connecting-IP 自选锁定 key，管理员口令的渐进锁定同时失效。仅调试时这样配。'
    );
  }
  if (settings.trustProxyHeaders && audit.valid.length === 0) {
    warnings.push(
      'WARN: [git-gateway] GITGW_TRUST_PROXY=true 但 GITGW_TRUSTED_PROXIES ' +
        (audit.invalid.length > 0 ? `里 ${audit.invalid.length} 条条目全部非法（见上）` : '为空') +
        '：没有对端被授权，所有客户端塌缩为代理 IP 这一个锁定 key。'
    );
  }
  return { ok: true, warning: warnings.length > 0 ? warnings.join('\n') : null };
}

module.exports = {
  loadGitGateConfig,
  validateGitGateStartup,
};
