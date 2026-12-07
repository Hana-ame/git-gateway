#!/usr/bin/env node
/**
 * scripts/security-mutations.mjs — 自动化安全变异校验。
 *
 * 为什么需要这个：
 *   「反向验证」（改坏安全代码 → 确认测试变红 → 还原）过去是**手工**做的。
 *   手工验证只对做的那一次有效：下一次有人重构了安全代码，没有任何机制
 *   保证测试仍然能抓住回归。安全测试最容易变成「永远绿的装饰」。
 *
 *   本脚本把每个安全防线定义成一个「变异体」（mutant）：把代码改回漏洞
 *   版本，然后跑测试。判据是**必须变红**。
 *     - 测试变红 → 该防线被测试覆盖   ✅ killed
 *     - 测试仍绿 → 该防线无人守护     ❌ survived
 *
 * 用法：
 *   node scripts/security-mutations.mjs            # 跑全部变异体
 *   node scripts/security-mutations.mjs token      # 只跑 id 含 xff 的
 *   node scripts/security-mutations.mjs --list     # 列出变异体
 *
 * 退出码：0 = 所有变异体都被杀死；1 = 有变异体存活（说明测试有盲区）
 *
 * 安全：只改工作区文件，每个变异体跑完立即从内存快照还原；
 *       进程退出（含 Ctrl-C / 异常）也会还原，不会留下坏代码。
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_TIMEOUT_MS = 300_000;

/**
 * 变异体定义：每条都对应一个真实的、曾经存在过的漏洞。
 * `find` 必须精确匹配当前代码；匹配不到说明代码已变，需要重新校准
 * （这本身也是一种信号：防线被改写过，值得人工复核）。
 */const MUTANTS = [
  {
    id: 'ci-poison-indirect-paths',
    security: 'CI 防投毒（间接执行面）',
    description:
      '把黑名单缩回只拦 .github/（修复前的状态），.gitmodules 等间接执行面重新可写',
    file: 'src/config.js',
    find: `  // Indirect CI-execution surface (root & nested).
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
  '**/.lfsconfig',`,
    replace: ``,
    guardTest: 'patch blocklist covers indirect CI-execution surface',
  },
  {
    id: 'github-token-env-priority',
    security: 'GITHUB_TOKEN 被 gh CLI 凭据静默覆盖',
    description:
      '删掉 env token 的优先分支，让宿主机 gh 凭据重新覆盖显式配置的 token',
    file: 'src/config.js',
    find: `    if (this.githubToken) {
      this._tokenSource = 'env/arg';
      return this.githubToken;
    }
`,
    replace: ``,
    guardTest: 'configured GITGW_GH_TOKEN wins over host gh CLI credentials',
  },
  {
    id: 'blocked-paths-env-noop',
    security: 'BLOCKED_PATCH_PATHS 环境变量静默失效',
    description:
      '让环境变量重新被忽略（修复前的 no-op 行为），只认内置默认值',
    file: 'src/config.js',
    find: `  const raw = String(env.GITGW_BLOCKED_PATCH_PATHS || '')`,
    replace: `  const raw = String('')`,
    guardTest: 'GITGW_BLOCKED_PATCH_PATHS env is honoured',
  },
  {
    id: 'patch-key-auth-bypass',
    security: 'Patch Key 鉴权被绕过（无 Key 也能提交）',
    description:
      '把缺少或错误 Key 时的拒绝分支改成直接放行，验证未授权提交必须被拦截',
    file: 'src/gate/patchAuth.js',
    find: `    const token = PatchKeyStore.extractToken(req);
    if (!token) {
      return {
        ok: false,
        status: 401,
        error: 'unauthorized',
        detail: 'valid patch key required (Authorization: Bearer <key> or X-Patch-Key)',
      };
    }`,
    replace: `    const token = PatchKeyStore.extractToken(req);
    if (!token) {
      return { ok: true, mode: 'open', nickname: null };
    }`,
    guardTest: 'Per-contributor Patch Key Auth',
  },
  {
    id: 'patch-nickname-spoof-bypass',
    security: '独立 Key 绑定的 nickname 可被冒充覆盖',
    description:
      '删掉 nickname 与 Key 归属不一致时的 403 拦截，验证冒充他人分支必须被测试抓住',
    file: 'src/gate/index.js',
    find: `      if (providedNick && providedNick.toLowerCase() !== patchAuth.nickname.toLowerCase()) {
        return sendJson(res, 403, {
          ok: false,
          status: 'failed',
          repo: \`\${owner}/\${repo}\`,
          error: 'nickname mismatch',
          detail: \`nickname '\${providedNick}' does not match key owner '\${patchAuth.nickname}'\`,
        });
      }`,
    replace: ``,
    guardTest: 'Per-contributor Patch Key Auth',
  },
  {
    id: 'ipv6-cidr-128bit',
    security: 'IPv6 白名单按 128 位前缀匹配',
    description:
      '把前缀上限退回 32 位（修复前的行为）。IPv6 白名单于是永远不命中 —— ' +
      '按 IPv6 部署时代理对端不再被信任，CF-Connecting-IP 与 XFF 整条被丢弃，' +
      '管理口令的渐进锁定退化成「所有客户端共用一个桶」。',
    // v3.4.6 起判定逻辑抽到 src/trustedIp.js 的 parseTrustedRule（校验与匹配同源），
    // find 目标文件随之改；前缀上限仍在同一行。
    file: 'src/gate/trustedIp.js',
    find: `  const bits = addr.family === 4 ? 32 : 128;`,
    replace: `  const bits = 32;`,
    guardTest: 'AUDIT-LOCK-9d',
  },
  {
    id: 'whitelist-audit-silenced',
    security: '白名单写错在启动时点名',
    description:
      '让非法条目仍然被识别、但不再产生任何警告 —— 运行期静默的老问题原样回来：' +
      '写明明白白的 localhost / 10.0.0.0/64，启动日志里一个字都没有。',
    file: 'src/gate/config.js',
    find: `    for (const bad of audit.invalid) {`,
    replace: `    for (const bad of []) {`,
    guardTest: 'AUDIT-LOCK-9f',
  },
];
const RESULTS = [];
/** 已修改文件的原始内容，用于任何情况下还原。 */
const SNAPSHOTS = new Map();

function restoreAll() {
  for (const [file, content] of SNAPSHOTS) {
    try {
      writeFileSync(file, content, 'utf-8');
    } catch (err) {
      console.error(`!! 无法还原 ${file}: ${err.message}`);
    }
  }
  SNAPSHOTS.clear();
}

// 无论正常结束、抛错还是 Ctrl-C，都必须还原源码。
process.on('exit', restoreAll);
process.on('SIGINT', () => {
  restoreAll();
  process.exit(130);
});
process.on('SIGTERM', () => {
  restoreAll();
  process.exit(143);
});

function runTests() {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf-8'));
  const cmd = pkg.scripts?.test || 'node --test';
  // 用 shell 执行，保持与 npm test 完全一致的语义
  return spawnSync(cmd, {
    cwd: ROOT,
    shell: true,
    encoding: 'utf-8',
    timeout: TEST_TIMEOUT_MS,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
}

function applyMutant(m) {
  const abs = path.join(ROOT, m.file);
  if (!SNAPSHOTS.has(abs)) SNAPSHOTS.set(abs, readFileSync(abs, 'utf-8'));
  const raw = SNAPSHOTS.get(abs);
  // Windows checkout 是 CRLF，而变异体里的 find 片段写的是 LF。不归一化的话
  // includes() 永远不命中，全部变异体都会被"跳过"伪装成通过。
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const original = raw.replace(/\r\n/g, '\n');
  if (!original.includes(m.find)) {
    return { applied: false, reason: 'find 片段未命中（代码已变，需重新校准变异体）' };
  }
  const mutated = original.replace(m.find, m.replace);
  if (mutated === original) {
    return { applied: false, reason: 'replace 未产生变化' };
  }
  writeFileSync(abs, eol === '\n' ? mutated : mutated.replace(/\n/g, eol), 'utf-8');
  return { applied: true };
}

function restoreOne(m) {
  const abs = path.join(ROOT, m.file);
  const snap = SNAPSHOTS.get(abs);
  if (snap !== undefined) writeFileSync(abs, snap, 'utf-8');
}

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const m of MUTANTS) {
    console.log(`${m.id}\n  ${m.security}\n  ${m.description}\n  ${m.file}\n`);
  }
  process.exit(0);
}
const filter = args.find((a) => !a.startsWith('-'));
const selected = filter ? MUTANTS.filter((m) => m.id.includes(filter)) : MUTANTS;

if (selected.length === 0) {
  console.error(`没有匹配 "${filter}" 的变异体`);
  process.exit(1);
}

console.log('=== 安全变异校验（每个变异体都必须让测试变红）===\n');

// 先确认基线是绿的：如果本来就有测试失败，后面的结论没有意义。
console.log('[0/N] 基线检查（未经变异的测试必须全绿）…');
const baseline = runTests();
if (baseline.status !== 0) {
  console.error('✗ 基线测试已经失败，无法进行变异校验。先修好测试。');
  console.error((baseline.stdout || '').split('\n').slice(-20).join('\n'));
  process.exit(1);
}
console.log('  基线绿 ✓\n');

let survivors = 0;
for (let i = 0; i < selected.length; i += 1) {
  const m = selected[i];
  console.log(`[${i + 1}/${selected.length}] ${m.id} — ${m.security}`);

  const applied = applyMutant(m);
  if (!applied.applied) {
    console.log(`  ⚠️  跳过：${applied.reason}`);
    RESULTS.push({ id: m.id, status: 'skipped', reason: applied.reason });
    restoreOne(m);
    continue;
  }

  let res;
  try {
    res = runTests();
  } finally {
    restoreOne(m);
  }

  const failed = res.status !== 0;
  if (failed) {
    // 进一步确认：失败的用例里是否真的有守护这条防线的那条
    const out = `${res.stdout || ''}\n${res.stderr || ''}`;
    const mentionsGuard = m.guardTest ? out.includes(m.guardTest) : true;
    if (mentionsGuard) {
      console.log(`  ✅ killed — 测试变红，且命中了守护用例`);
      if (m.guardTest) console.log(`     "${m.guardTest}"`);
      RESULTS.push({ id: m.id, status: 'killed', guard: true });
    } else {
      // 测试红了，但不是守护这条防线的那条用例红了 —— 等于这条防线
      // 依然没人守护。这必须算失败，否则会出现「删掉守护测试后工具
      // 仍报全部 killed」的假绿。
      survivors += 1;
      console.log(`  ❌ WRONG-GUARD — 测试变红了，但不是守护用例`);
      console.log(`     期望失败输出含：${m.guardTest}`);
      console.log(`     说明该防线的专属用例缺失或已失效。`);
      RESULTS.push({ id: m.id, status: 'killed-wrong-guard' });
    }
  } else {
    survivors += 1;
    console.log(`  ❌ SURVIVED — 防线被破坏但测试仍然全绿！`);
    console.log(`     说明「${m.security}」没有测试守护，需要补用例。`);
    RESULTS.push({ id: m.id, status: 'survived' });
  }
  console.log('');
}

// 最终确认工作区已还原
const dirty = spawnSync('git status --porcelain', { cwd: ROOT, encoding: 'utf-8', shell: true });
if ((dirty.stdout || '').trim().length > 0) {
  console.error('!! 警告：变异校验后工作区仍有改动，可能有文件未还原：');
  console.error(dirty.stdout);
}

const killed = RESULTS.filter((r) => r.status === 'killed').length;
const wrongGuard = RESULTS.filter((r) => r.status === 'killed-wrong-guard').length;
const skipped = RESULTS.filter((r) => r.status === 'skipped').length;
console.log('=== 汇总 ===');
console.log(`  变异体总数: ${selected.length}`);
console.log(`  killed:     ${killed}`);
if (wrongGuard) console.log(`  killed(非预期用例): ${wrongGuard}`);
if (skipped) console.log(`  skipped:    ${skipped}`);
console.log(`  survived:   ${survivors}`);

if (survivors > 0) {
  console.error(`\n✗ ${survivors} 个变异体未被正确杀死 —— 这些安全防线没有专属测试守护。`);
  process.exit(1);
}
if (skipped > 0) {
  console.error(`\n⚠️  ${skipped} 个变异体被跳过（find 未命中），需重新校准。`);
  process.exit(1);
}
console.log('\n✓ 所有变异体都被杀死：每条安全防线都有测试守护。');
