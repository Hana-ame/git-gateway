// src/patchAuth.js — Zero-dependency per-contributor Key Auth (bound to nickname) with JSON/text hot-reload
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { validateNickname } = require('./models');

function safeTokenEqual(provided, expected) {
  if (!provided || !expected) return false;
  const ha = crypto.createHash('sha256').update(String(provided), 'utf-8').digest();
  const hb = crypto.createHash('sha256').update(String(expected), 'utf-8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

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
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return new RegExp(re + '$', 'i');
}

function normalizeRepos(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(',')
        .map((s) => s.trim());
  return list
    .map((s) => String(s || '').trim().replace(/^\/+|\/+$/g, ''))
    .filter(Boolean);
}

function normalizeEntry(rawNick, rawSpec) {
  let nick;
  try {
    nick = validateNickname(rawNick);
  } catch {
    return null;
  }
  let key = '';
  let repos = [];
  if (typeof rawSpec === 'string') {
    key = rawSpec.trim();
  } else if (rawSpec && typeof rawSpec === 'object') {
    key = String(rawSpec.key ?? rawSpec.token ?? '').trim();
    repos = normalizeRepos(rawSpec.repos);
  }
  if (!key) return null;
  return { nickname: nick, key, repos };
}

/**
 * Parse contributor keys from JSON text.
 * Supported shapes:
 *   1) { "alice": "sk_aaa", "bob": { "key": "sk_bbb", "repos": ["owner/repo"] } }
 *   2) [ { "nickname": "alice", "key": "sk_aaa", "repos": ["owner/repo"] } ]
 *   3) { "keys": [ ... ] }
 */
function parsePatchKeysJson(text) {
  const parsed = JSON.parse(text);
  const out = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const entry = normalizeEntry(item.nickname, item);
      if (entry) out.push(entry);
    }
    return out;
  }
  if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.keys)) {
      for (const item of parsed.keys) {
        if (!item || typeof item !== 'object') continue;
        const entry = normalizeEntry(item.nickname, item);
        if (entry) out.push(entry);
      }
      return out;
    }
    for (const [nick, spec] of Object.entries(parsed)) {
      const entry = normalizeEntry(nick, spec);
      if (entry) out.push(entry);
    }
    return out;
  }
  throw new Error('patch keys JSON must be an object or array');
}

/**
 * Parse contributor keys from plain text (one entry per line, `#` comments allowed).
 * Supported line formats:
 *   alice=sk_aaa
 *   alice=sk_aaa owner/repo1,owner/repo2
 *   bob:sk_bbb owner/repo1 # trailing comment
 */
function parsePatchKeysText(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const firstSpace = line.search(/\s+/);
    const pair = firstSpace >= 0 ? line.slice(0, firstSpace) : line;
    const rest = firstSpace >= 0 ? line.slice(firstSpace).trim() : '';
    const sepIdx = pair.indexOf('=') >= 0 ? pair.indexOf('=') : pair.indexOf(':');
    if (sepIdx <= 0) continue;
    const nick = pair.slice(0, sepIdx).trim();
    const key = pair.slice(sepIdx + 1).trim();
    const repoPart = rest ? rest.replace(/#.*$/, '').trim() : '';
    const repos = repoPart ? normalizeRepos(repoPart) : [];
    const entry = normalizeEntry(nick, { key, repos });
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * Parse inline PATCH_KEYS env value:
 *   - JSON object/array string if it starts with `{` or `[`
 *   - Otherwise comma-separated `nick=key` pairs (e.g. `alice=sk_aaa,bob=sk_bbb`)
 * Throws on invalid/unparseable non-empty input (fail-closed).
 */
function parseInlinePatchKeys(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((item) => normalizeEntry(item?.nickname, item)).filter(Boolean);
  }
  if (typeof raw === 'object') {
    return Object.entries(raw)
      .map(([nick, spec]) => normalizeEntry(nick, spec))
      .filter(Boolean);
  }
  const trimmed = String(raw).trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return parsePatchKeysJson(trimmed);
    } catch (err) {
      throw new Error(`failed to parse inline PATCH_KEYS JSON: ${err.message}`);
    }
  }
  const out = [];
  for (const part of trimmed.split(',')) {
    const item = part.trim();
    if (!item) continue;
    const sepIdx = item.indexOf('=') >= 0 ? item.indexOf('=') : item.indexOf(':');
    if (sepIdx <= 0) {
      throw new Error(`invalid inline PATCH_KEYS entry (missing '=' or ':'): '${item}'`);
    }
    const nick = item.slice(0, sepIdx).trim();
    const key = item.slice(sepIdx + 1).trim();
    const entry = normalizeEntry(nick, key);
    if (!entry) {
      throw new Error(`invalid inline PATCH_KEYS entry for nickname '${nick}'`);
    }
    out.push(entry);
  }
  return out;
}

class PatchKeyStore {
  constructor({ keysFile = null, inlineKeys = null, sharedKey = '', adminToken = '', authRequired = false } = {}) {
    this.keysFile = keysFile ? path.resolve(keysFile) : null;
    this.sharedKey = String(sharedKey || '').trim();
    this.adminToken = String(adminToken || '').trim();
    this.authRequired = Boolean(authRequired);
    this._hasInlineKeysConfigured = Array.isArray(inlineKeys)
      ? inlineKeys.length > 0
      : (inlineKeys && typeof inlineKeys === 'object'
        ? Object.keys(inlineKeys).length > 0
        : Boolean(String(inlineKeys || '').trim()));
    this._keysConfigured = Boolean(this.keysFile) || this._hasInlineKeysConfigured;
    this._inlineEntries = parseInlinePatchKeys(inlineKeys);
    this._fileSig = null;
    this._fileEntries = [];
    this._fileLoadedOnce = false;
    this._fileLoadError = null;
    this._loadFile();
  }

  _loadFile() {
    if (!this.keysFile) {
      this._fileEntries = [];
      return;
    }
    try {
      const st = fs.statSync(this.keysFile);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (sig === this._fileSig) return;
      const text = fs.readFileSync(this.keysFile, 'utf-8');
      const trimmed = text.trim();
      let parsed;
      if (!trimmed) {
        parsed = [];
      } else if (this.keysFile.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
        parsed = parsePatchKeysJson(trimmed);
      } else {
        parsed = parsePatchKeysText(text);
      }
      this._fileEntries = parsed;
      this._fileSig = sig;
      this._fileLoadedOnce = true;
      this._fileLoadError = null;
    } catch (err) {
      // Fail-closed: NEVER clear last known good _fileEntries on reload error
      this._fileLoadError = err.message || String(err);
      console.error(`[git-gateway] failed to load patch keys file (${this._fileLoadError})`);
    }
  }

  getEntries() {
    this._loadFile();
    // Merge inline + file entries; file entry overrides inline entry for the same nickname
    const byNick = new Map();
    for (const e of this._inlineEntries) byNick.set(e.nickname.toLowerCase(), e);
    for (const e of this._fileEntries) byNick.set(e.nickname.toLowerCase(), e);
    return Array.from(byNick.values());
  }

  isEnabled() {
    return this.authRequired || Boolean(this.sharedKey) || this._keysConfigured || this.getEntries().length > 0;
  }

  info() {
    const entries = this.getEntries();
    return {
      enabled: this.authRequired || Boolean(this.sharedKey) || this._keysConfigured || entries.length > 0,
      required: this.authRequired,
      shared_key_configured: Boolean(this.sharedKey),
      keys_count: entries.length,
      keys_file_configured: Boolean(this.keysFile),
      keys_file_error: this._fileLoadError ? true : false,
    };
  }

  /**
   * Extract contributor token from Authorization: Bearer <key> or X-Patch-Key header.
   */
  static extractToken(req) {
    const auth = String(req.headers.authorization || '');
    if (auth.toLowerCase().startsWith('bearer ')) {
      return auth.slice(7).trim();
    }
    if (req.headers['x-patch-key']) {
      return String(req.headers['x-patch-key']).trim();
    }
    return '';
  }

  /**
   * Authenticate a patch submission for `owner/repo`.
   * Always iterates all entries with constant-time comparison to avoid timing leaks.
   */
  authenticate(req, owner, repo) {
    const entries = this.getEntries();
    const hasSharedKey = Boolean(this.sharedKey);
    if (entries.length === 0 && !hasSharedKey) {
      if (this.keysFile && !this._fileLoadedOnce) {
        return {
          ok: false,
          status: 503,
          error: 'patch auth keys unavailable',
          detail: 'configured patch keys file could not be loaded (fail-closed)',
        };
      }
      if (this.authRequired || this._keysConfigured) {
        return {
          ok: false,
          status: 503,
          error: 'patch auth required',
          detail: 'patch authentication is configured or required, but no valid keys are currently loaded',
        };
      }
      return { ok: true, mode: 'open', nickname: null };
    }

    const token = PatchKeyStore.extractToken(req);
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        detail: 'valid patch key required (Authorization: Bearer <key> or X-Patch-Key)',
      };
    }

    let matched = null;
    for (const entry of entries) {
      if (safeTokenEqual(token, entry.key)) {
        matched = entry;
      }
    }
    const matchedShared = hasSharedKey && safeTokenEqual(token, this.sharedKey);
    const matchedAdmin = Boolean(this.adminToken) && safeTokenEqual(token, this.adminToken);

    if (!matched) {
      if (matchedShared || matchedAdmin) {
        return {
          ok: true,
          mode: matchedAdmin ? 'admin' : 'shared',
          nickname: null,
        };
      }
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        detail: 'invalid patch key',
      };
    }

    if (matched.repos.length > 0) {
      const target = `${owner}/${repo}`;
      const allowed = matched.repos.some((pat) => globToRegExp(pat).test(target));
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          error: 'repo not allowed for contributor key',
          detail: `contributor '${matched.nickname}' is not permitted to submit patches to ${target}`,
        };
      }
    }

    return {
      ok: true,
      mode: 'key',
      nickname: matched.nickname,
      repos: matched.repos,
    };
  }
}

module.exports = {
  PatchKeyStore,
  parsePatchKeysJson,
  parsePatchKeysText,
  parseInlinePatchKeys,
  safeTokenEqual,
};
