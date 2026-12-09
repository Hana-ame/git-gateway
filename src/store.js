// src/store.js — Admin prompt & TODO store with atomic JSON persistence + memory fallback
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const STATE_VERSION = 1;

const DEFAULT_GLOBAL_PROMPT = `# AI Agent Collaboration Guide — \`{{OWNER}}/{{REPO}}\`

You are collaborating on **{{OWNER}}/{{REPO}}** through a zero-permission Git patch gateway (\`git-gateway\`).
You do **NOT** need a GitHub account, SSH key, or Personal Access Token.

## Step 1 — Ask the User for Their Nickname (MANDATORY)
Before doing any code changes or submissions, ask the user to choose a short **nickname**
(letters, digits, \`-\`, \`_\`, 1–32 chars, e.g. \`alice\` or \`dev-bob\`).
All of your submitted changes will be pushed to the isolated branch:
\`<nickname>/<original_branch>\` (for example, \`alice/main\`), and a CI/CD Pull Request will be opened against \`<original_branch>\`.

## Step 2 — Read the TODO List
Fetch the latest task list from the TODO endpoint:
- **TODO Endpoint**: \`GET {{TODO_URL}}\`

## Step 3 — Clone the Repository (with Proxy Fallback)
1. First, try cloning directly from GitHub:
   \`\`\`bash
   git clone {{GITHUB_URL}}
   \`\`\`
2. If GitHub is unreachable, slow, or private, clone via this gateway's **read-only clone proxy** (zero credentials needed):
   \`\`\`bash
   git clone {{CLONE_PROXY_URL}}
   \`\`\`
> Note: Direct \`git push\` to the proxy is disabled (403). All contributions MUST be submitted via the Patch API below.

## Step 4 — Make Changes & Generate a Patch
Generate a patch via \`git diff > changes.patch\` or \`git format-patch --stdout --base=<base_sha> <base_branch>..HEAD > changes.patch\`.

## Step 5 — Submit Patch (Auto-Push & Open CI/CD PR)
\`\`\`bash
curl -sS -X POST "{{PATCH_URL}}?nickname=<NICKNAME>&base_branch={{DEFAULT_BASE_BRANCH}}&message=feat:+describe+change" \\
  --data-binary @changes.patch
\`\`\`

## Step 6 — Check CI/CD Status & Read Error Logs
\`\`\`bash
curl -sS "{{PRS_URL}}/<PR_NUMBER>/ci"
curl -sS "{{PRS_URL}}/<PR_NUMBER>/logs"
\`\`\`
`;

const DEFAULT_TODO_TEMPLATE = `# TODO List — \`{{OWNER}}/{{REPO}}\`

*(Admin has not configured a TODO list for this repository yet. Ask the maintainer to update it via \`PUT /admin/{{REPO_PATH}}/todo\`.)*
`;

function emptyState() {
  return {
    version: STATE_VERSION,
    global_prompt: null,
    repo_prompts: {},
    repo_todos: {},
  };
}

function cloneState(state) {
  return JSON.parse(JSON.stringify(state));
}

class ContentStore {
  constructor(contentDir = null) {
    this._dir = contentDir ? path.resolve(contentDir) : null;
    this._statePath = this._dir ? path.join(this._dir, 'content.json') : null;
    this._reposDir = this._dir ? path.join(this._dir, 'repos') : null;
    this._persistent = false;
    this._degradedReason = null;
    this._lastError = null;
    this._state = emptyState();
    this._sig = null;

    if (this._dir) {
      this._initPersistence();
    }
    if (!this._persistent) {
      console.warn(
        `[git-gateway] content persistence DISABLED (${this._degradedReason || 'GITGW_CONTENT_DIR not configured'}) — Admin prompts/TODOs will be lost on restart`
      );
    }
  }

  _initPersistence() {
    try {
      fs.mkdirSync(this._dir, { recursive: true });
      if (this._reposDir) fs.mkdirSync(this._reposDir, { recursive: true });
      const probe = path.join(this._dir, `.write-probe-${process.pid}-${Date.now()}`);
      fs.writeFileSync(probe, 'ok', 'utf-8');
      fs.unlinkSync(probe);
    } catch (err) {
      this._degradedReason = `${this._dir} is not writable (${err.code || err.name}: ${err.message})`;
      return;
    }

    this._persistent = true;
    try {
      this._reload(true);
    } catch (err) {
      this._degradedReason = `existing content.json could not be loaded: ${err.message}`;
      this._quarantine();
    }
  }

  _quarantine() {
    if (!this._statePath || !fs.existsSync(this._statePath)) {
      this._state = emptyState();
      this._sig = null;
      return;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const rand = crypto.randomBytes(4).toString('hex');
    const target = path.join(this._dir, `content.corrupt-${stamp}-${rand}.json`);
    try {
      fs.renameSync(this._statePath, target);
      console.error(`[git-gateway] corrupt content.json quarantined to ${target}`);
    } catch {
      // ignore
    }
    this._state = emptyState();
    this._sig = null;
  }

  _repoShardPath(key) {
    if (!this._reposDir) return null;
    return path.join(this._reposDir, `${encodeURIComponent(key)}.json`);
  }

  _signature() {
    if (!this._dir) return null;
    const parts = [];
    if (this._statePath) {
      try {
        const st = fs.statSync(this._statePath);
        parts.push(`g:${st.mtimeMs}:${st.size}`);
      } catch { /* no global file yet */ }
    }
    if (this._reposDir) {
      try {
        const files = fs.readdirSync(this._reposDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
        for (const f of files) {
          try {
            const st = fs.statSync(path.join(this._reposDir, f));
            parts.push(`${f}:${st.mtimeMs}:${st.size}`);
          } catch { /* transient rename */ }
        }
      } catch { /* ignore */ }
    }
    return parts.length > 0 ? parts.join('|') : null;
  }

  _reload(force = false) {
    if (!this._persistent) return;
    const sig = this._signature();
    if (!force && sig === this._sig) return;
    if (!sig) {
      this._sig = null;
      this._state = emptyState();
      return;
    }
    const state = emptyState();
    if (this._statePath && fs.existsSync(this._statePath)) {
      const raw = JSON.parse(fs.readFileSync(this._statePath, 'utf-8'));
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('content store root must be a JSON object');
      }
      if (raw.global_prompt && typeof raw.global_prompt.content === 'string') {
        state.global_prompt = raw.global_prompt;
      }
      for (const key of ['repo_prompts', 'repo_todos']) {
        if (raw[key] && typeof raw[key] === 'object') {
          for (const [k, v] of Object.entries(raw[key])) {
            if (v && typeof v === 'object' && typeof v.content === 'string') {
              state[key][k.toLowerCase()] = v;
            }
          }
        }
      }
    }
    if (this._reposDir && fs.existsSync(this._reposDir)) {
      const files = fs.readdirSync(this._reposDir).filter((f) => f.endsWith('.json') && !f.startsWith('.')).sort();
      for (const f of files) {
        try {
          const shard = JSON.parse(fs.readFileSync(path.join(this._reposDir, f), 'utf-8'));
          if (!shard || typeof shard !== 'object' || typeof shard.repo_key !== 'string') continue;
          const rk = shard.repo_key.toLowerCase();
          if (shard.prompt === null) {
            delete state.repo_prompts[rk];
          } else if (shard.prompt && typeof shard.prompt.content === 'string') {
            state.repo_prompts[rk] = shard.prompt;
          }
          if (shard.todo && typeof shard.todo.content === 'string') {
            state.repo_todos[rk] = shard.todo;
          }
        } catch { /* ignore transient shard read */ }
      }
    }
    this._state = state;
    this._sig = sig;
  }

  _writeAtomic(stateToWrite) {
    if (!this._persistent || !this._statePath) return;
    const tmp = path.join(this._dir, `.content-${crypto.randomBytes(6).toString('hex')}.json`);
    let fd = null;
    try {
      const payload = JSON.stringify(stateToWrite, null, 2);
      fd = fs.openSync(tmp, 'w');
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this._statePath);
      this._sig = this._signature();
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      this._lastError = `${err.code || err.name}: ${err.message}`;
      throw err;
    }
  }

  _isLockStale(lockPath, staleMs) {
    let st;
    try {
      st = fs.statSync(lockPath);
    } catch {
      return { stale: false, ino: null };
    }
    const ageMs = Date.now() - st.mtimeMs;
    if (ageMs > staleMs) {
      return { stale: true, ino: st.ino };
    }
    if (ageMs > 500) {
      try {
        const raw = fs.readFileSync(lockPath, 'utf-8').trim();
        const pid = Number(raw.split(':')[0]);
        if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if (killErr && killErr.code === 'ESRCH') {
              return { stale: true, ino: st.ino };
            }
          }
        }
      } catch {
        // Ignore transient read errors while lock is being written
      }
    }
    return { stale: false, ino: st.ino };
  }

  _tryReclaimStaleLock(lockPath, staleMs) {
    const check = this._isLockStale(lockPath, staleMs);
    if (!check.stale || check.ino === null) return false;
    // Re-verify inode immediately before atomic rename so concurrent waiters never
    // unlink a freshly acquired lock owned by another process (fixes F-14 TOCTOU).
    try {
      const st2 = fs.statSync(lockPath);
      if (st2.ino !== check.ino) return false;
      const stalePath = `${lockPath}.stale.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.renameSync(lockPath, stalePath);
      try { fs.unlinkSync(stalePath); } catch { /* ignore */ }
      return true;
    } catch {
      return false;
    }
  }

  _releaseFileLock(lockPath, lockFd, myIno) {
    if (typeof lockFd === 'number' && lockFd >= 0) {
      try { fs.closeSync(lockFd); } catch { /* ignore */ }
    }
    try {
      // Only unlink if the lock file still has our exact inode (never delete a newer holder's lock).
      const st = fs.statSync(lockPath);
      if (myIno === null || st.ino === myIno) {
        fs.unlinkSync(lockPath);
      }
    } catch { /* ignore */ }
  }

  _tryAcquireLockOnce(lockPath) {
    const lockFd = fs.openSync(lockPath, 'wx');
    try {
      const token = crypto.randomBytes(8).toString('hex');
      fs.writeFileSync(lockFd, `${process.pid}:${Date.now()}:${token}\n`, 'utf-8');
      let myIno = null;
      try {
        myIno = fs.fstatSync(lockFd).ino;
      } catch { /* ignore */ }
      return { lockFd, myIno };
    } catch (err) {
      try { fs.closeSync(lockFd); } catch { /* ignore */ }
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
      throw err;
    }
  }

  _withFileLock(fn, { staleMs = 15_000, maxAttempts = 40 } = {}) {
    if (!this._persistent || !this._dir) return fn();
    const lockPath = path.join(this._dir, '.content.lock');
    let handle = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        handle = this._tryAcquireLockOnce(lockPath);
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (this._tryReclaimStaleLock(lockPath, staleMs)) {
            continue;
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
          continue;
        }
        throw err;
      }
    }
    if (!handle) {
      throw new Error('Failed to acquire .content.lock within timeout');
    }
    try {
      return fn();
    } finally {
      this._releaseFileLock(lockPath, handle.lockFd, handle.myIno);
    }
  }

  async _withFileLockAsync(fn, { staleMs = 15_000, maxAttempts = 60, baseDelayMs = 5 } = {}) {
    if (!this._persistent || !this._dir) return await fn();
    const lockPath = path.join(this._dir, '.content.lock');
    let handle = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        handle = this._tryAcquireLockOnce(lockPath);
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (this._tryReclaimStaleLock(lockPath, staleMs)) {
            continue;
          }
          // Non-blocking jittered backoff so concurrent admin writes never freeze the event loop (F-14).
          const jitter = Math.floor(Math.random() * 6);
          const delayMs = Math.min(25, baseDelayMs + Math.floor(attempt / 4) * 2 + jitter);
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw err;
      }
    }
    if (!handle) {
      throw new Error('Failed to acquire .content.lock within timeout');
    }
    try {
      return await fn();
    } finally {
      this._releaseFileLock(lockPath, handle.lockFd, handle.myIno);
    }
  }

  _writeFileAtomic(targetPath, payloadObj) {
    const dir = path.dirname(targetPath);
    const tmp = path.join(dir, `.tmp-${crypto.randomBytes(6).toString('hex')}.json`);
    let fd = null;
    try {
      const payload = JSON.stringify(payloadObj, null, 2);
      fd = fs.openSync(tmp, 'w');
      fs.writeFileSync(fd, payload, 'utf-8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, targetPath);
      this._sig = this._signature();
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
      this._lastError = `${err.code || err.name}: ${err.message}`;
      throw err;
    }
  }

  _applyRepoShardMutation(repoKey, fn) {
    const key = repoKey.toLowerCase();
    if (!this._persistent || !this._reposDir) {
      const shard = {
        version: STATE_VERSION,
        repo_key: key,
        prompt: this._state.repo_prompts[key] || null,
        todo: this._state.repo_todos[key] || null,
      };
      const res = fn(shard);
      if (shard.prompt) this._state.repo_prompts[key] = shard.prompt;
      else delete this._state.repo_prompts[key];
      if (shard.todo) this._state.repo_todos[key] = shard.todo;
      else delete this._state.repo_todos[key];
      return res;
    }
    fs.mkdirSync(this._reposDir, { recursive: true });
    const shardPath = this._repoShardPath(key);
    let shard = {
      version: STATE_VERSION,
      repo_key: key,
      prompt: this._state.repo_prompts[key] || null,
      todo: this._state.repo_todos[key] || null,
    };
    if (fs.existsSync(shardPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(shardPath, 'utf-8'));
        if (parsed && typeof parsed === 'object') {
          shard = {
            version: STATE_VERSION,
            repo_key: key,
            prompt: parsed.prompt !== undefined ? parsed.prompt : shard.prompt,
            todo: parsed.todo !== undefined ? parsed.todo : shard.todo,
          };
        }
      } catch { /* overwrite corrupt shard */ }
    }
    const res = fn(shard);
    this._writeFileAtomic(shardPath, shard);
    if (shard.prompt) this._state.repo_prompts[key] = shard.prompt;
    else delete this._state.repo_prompts[key];
    if (shard.todo) this._state.repo_todos[key] = shard.todo;
    else delete this._state.repo_todos[key];
    this._lastError = null;
    return res;
  }

  _withRepoLock(repoKey, fn, opts = {}) {
    if (!this._persistent || !this._reposDir) return fn();
    fs.mkdirSync(this._reposDir, { recursive: true });
    const lockPath = path.join(this._reposDir, `.${encodeURIComponent(repoKey.toLowerCase())}.lock`);
    const staleMs = opts.staleMs ?? 15_000;
    const maxAttempts = opts.maxAttempts ?? 40;
    let handle = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        handle = this._tryAcquireLockOnce(lockPath);
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (this._tryReclaimStaleLock(lockPath, staleMs)) continue;
          const waitUntil = Date.now() + 25;
          while (Date.now() < waitUntil) { /* brief sync backoff */ }
          continue;
        }
        throw err;
      }
    }
    if (!handle) throw new Error(`Failed to acquire repo lock for ${repoKey}`);
    try { return fn(); } finally { this._releaseFileLock(lockPath, handle.lockFd, handle.myIno); }
  }

  async _withRepoLockAsync(repoKey, fn, opts = {}) {
    if (!this._persistent || !this._reposDir) return fn();
    fs.mkdirSync(this._reposDir, { recursive: true });
    const lockPath = path.join(this._reposDir, `.${encodeURIComponent(repoKey.toLowerCase())}.lock`);
    const staleMs = opts.staleMs ?? 15_000;
    const maxAttempts = opts.maxAttempts ?? 40;
    let handle = null;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        handle = this._tryAcquireLockOnce(lockPath);
        break;
      } catch (err) {
        if (err && err.code === 'EEXIST') {
          if (this._tryReclaimStaleLock(lockPath, staleMs)) continue;
          await new Promise((r) => setTimeout(r, 15));
          continue;
        }
        throw err;
      }
    }
    if (!handle) throw new Error(`Failed to acquire repo lock for ${repoKey}`);
    try { return await fn(); } finally { this._releaseFileLock(lockPath, handle.lockFd, handle.myIno); }
  }

  _applyMutation(fn) {
    if (this._persistent) {
      try {
        this._reload(true);
      } catch (err) {
        this._lastError = `runtime reload failed, quarantining corrupt store: ${err.message}`;
        this._quarantine();
      }
    }
    const nextState = cloneState(this._state);
    fn(nextState);
    this._writeAtomic(nextState);
    this._state = nextState;
    this._lastError = null;
    return true;
  }

  _mutate(fn) {
    return this._withFileLock(() => this._applyMutation(fn));
  }

  async _mutateAsync(fn) {
    return this._withFileLockAsync(() => this._applyMutation(fn));
  }

  _snapshot() {
    if (this._persistent) {
      try {
        this._reload(false);
      } catch (err) {
        this._lastError = `runtime reload failed, quarantining corrupt store: ${err.message}`;
        this._quarantine();
      }
    }
    return this._state;
  }

  info() {
    const st = this._snapshot();
    return {
      mode: this._persistent ? 'file' : 'memory',
      configured: Boolean(this._dir),
      degraded_reason: this._degradedReason,
      last_error: this._lastError,
      global_prompt_customized: Boolean(st.global_prompt),
      repo_prompt_count: Object.keys(st.repo_prompts || {}).length,
      repo_todo_count: Object.keys(st.repo_todos || {}).length,
    };
  }

  getGlobalPrompt() {
    const entry = this._snapshot().global_prompt;
    if (entry) return { ...entry };
    return { content: DEFAULT_GLOBAL_PROMPT, updated_at: null, is_default: true };
  }

  getRepoPrompt(owner, repo) {
    const st = this._snapshot();
    const key = `${owner}/${repo}`.toLowerCase();
    if (st.repo_prompts[key]) return { ...st.repo_prompts[key], scope: 'repo' };
    if (st.global_prompt) return { ...st.global_prompt, scope: 'global' };
    return { content: DEFAULT_GLOBAL_PROMPT, updated_at: null, is_default: true, scope: 'builtin_default' };
  }

  getTodo(owner, repo) {
    const st = this._snapshot();
    const key = `${owner}/${repo}`.toLowerCase();
    if (st.repo_todos[key]) return { ...st.repo_todos[key] };
    return { content: DEFAULT_TODO_TEMPLATE, updated_at: null, is_default: true };
  }

  setGlobalPrompt(content) {
    const entry = { content, updated_at: new Date().toISOString(), is_default: false };
    this._mutate((st) => { st.global_prompt = { ...entry }; });
    return entry;
  }

  setRepoPrompt(owner, repo, content) {
    const key = `${owner}/${repo}`.toLowerCase();
    const entry = { content, updated_at: new Date().toISOString(), is_default: false, scope: 'repo' };
    this._withRepoLock(key, () => this._applyRepoShardMutation(key, (shard) => { shard.prompt = { ...entry }; }));
    return entry;
  }

  deleteRepoPrompt(owner, repo) {
    const key = `${owner}/${repo}`.toLowerCase();
    return this._withRepoLock(key, () => this._applyRepoShardMutation(key, (shard) => {
      const existed = Boolean(shard.prompt);
      shard.prompt = null;
      return existed;
    }));
  }

  setTodo(owner, repo, content) {
    const key = `${owner}/${repo}`.toLowerCase();
    const entry = { content, updated_at: new Date().toISOString(), is_default: false };
    this._withRepoLock(key, () => this._applyRepoShardMutation(key, (shard) => { shard.todo = { ...entry }; }));
    return entry;
  }

  async setGlobalPromptAsync(content) {
    const entry = { content, updated_at: new Date().toISOString(), is_default: false };
    await this._mutateAsync((st) => { st.global_prompt = { ...entry }; });
    return entry;
  }

  async setRepoPromptAsync(owner, repo, content) {
    const key = `${owner}/${repo}`.toLowerCase();
    const entry = { content, updated_at: new Date().toISOString(), is_default: false, scope: 'repo' };
    await this._withRepoLockAsync(key, () => this._applyRepoShardMutation(key, (shard) => { shard.prompt = { ...entry }; }));
    return entry;
  }

  async deleteRepoPromptAsync(owner, repo) {
    const key = `${owner}/${repo}`.toLowerCase();
    return this._withRepoLockAsync(key, () => this._applyRepoShardMutation(key, (shard) => {
      const existed = Boolean(shard.prompt);
      shard.prompt = null;
      return existed;
    }));
  }

  async setTodoAsync(owner, repo, content) {
    const key = `${owner}/${repo}`.toLowerCase();
    const entry = { content, updated_at: new Date().toISOString(), is_default: false };
    await this._withRepoLockAsync(key, () => this._applyRepoShardMutation(key, (shard) => { shard.todo = { ...entry }; }));
    return entry;
  }
}

module.exports = { ContentStore, DEFAULT_GLOBAL_PROMPT, DEFAULT_TODO_TEMPLATE };
