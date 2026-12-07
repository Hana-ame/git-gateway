// src/trustedIp.js — 可信代理对端判定：白名单解析、启动审计与 CIDR 匹配
//
// 独立成模块的原因：这是一份**同时**被 src/app.js（每请求的信任判定）与
// src/config.js（启动期白名单审计）使用的逻辑。校验与匹配必须是同一个解析器，
// 否则会出现「启动时说过得去、运行时永远不命中」的规则 —— `1.2.3.4/64`、
// `fd00::/129` 这类笔误的实际后果就是这样，而且运行期完全静默。
// 放在 app.js 里会导致 config.js 反向依赖 app.js（循环），所以单独一层。
'use strict';

const net = require('net');
const { parseIpv6ToBigInt } = require('../githubClient');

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
  const lower = bare.toLowerCase();
  if (lower.startsWith('::ffff:')) {
    const rest = lower.slice(7);
    if (net.isIP(rest) === 4) return rest;
  }
  if (net.isIP(lower) === 6) return lower;
  return bare;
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
  let s = String(raw || '').trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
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

/** 解析一条白名单规则（单 IP 或 CIDR）。校验与匹配共用它，见文件头注释。 */
function parseTrustedRule(raw) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: '空条目' };
  const slash = text.indexOf('/');
  const netText = slash === -1 ? text : text.slice(0, slash);
  const addr = parseIpAddress(netText);
  if (!addr) {
    return {
      ok: false,
      reason: `「${netText}」不是 IP 字面量（要 1.2.3.4 或 2001:db8::1 这种裸地址，不要写域名）`,
    };
  }
  const bits = addr.family === 4 ? 32 : 128;
  const value = addr.family === 4 ? addr.v4 : addr.v6;
  const mappedHint =
    addr.family === 4 && netText.toLowerCase().includes('::ffff:')
      ? '；IPv4-mapped 请写成点分形式，例如 127.0.0.1/32'
      : '';
  if (slash === -1) return { ok: true, rule: { family: addr.family, net: value, bits, prefix: bits } };
  const prefixText = text.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) {
    return { ok: false, reason: `前缀「${prefixText}」不是 0–${bits} 的十进制整数${mappedHint}` };
  }
  const prefix = Number(prefixText);
  if (prefix > bits) {
    return {
      ok: false,
      reason: `${netText} 是 IPv${addr.family}，前缀最长 /${bits}，写 /${prefix} 会让这条规则永不命中${mappedHint}`,
    };
  }
  return { ok: true, rule: { family: addr.family, net: value, bits, prefix } };
}

/**
 * 启动期白名单审计。
 *
 * 三种「写了但不生效 / 生效过头」的情况必须在启动时说：
 *  1. 语法非法（`localhost`、`10.0.0.0/64`、`fd00::/129`）—— 运行期只会静默跳过；
 *  2. 全部非法 —— 等价于白名单为空，即不信任任何代理，转发头整条被丢弃；
 *  3. 前缀 0 —— 等于把锁定与限流的 key 交给任意客户端自选。
 *
 * @param {string[]} rules
 * @returns {{ valid: string[], invalid: { rule: string, reason: string }[], open: string[] }}
 */
function auditTrustedProxies(rules) {
  const valid = [];
  const invalid = [];
  const open = [];
  for (const item of Array.isArray(rules) ? rules : []) {
    const text = String(item ?? '').trim();
    if (!text) continue;
    const parsed = parseTrustedRule(text);
    if (!parsed.ok) {
      invalid.push({ rule: text, reason: parsed.reason });
      continue;
    }
    valid.push(text);
    if (parsed.rule.prefix === 0) open.push(text);
  }
  return { valid, invalid, open };
}

/**
 * CIDR / 单 IP 匹配，IPv4 与 IPv6 各自按自身位宽比较（32 / 128）。
 *
 * 地址族必须一致：`0.0.0.0/0` 不匹配任何 IPv6 地址，`::/0` 也不匹配 IPv4。
 * 环回不再隐式可信：本机进程与远端攻击者的能力相同，必须靠白名单显式授权。
 */
function ipMatchesTrusted(ip, rules) {
  const target = parseIpAddress(ip);
  if (!target) return false;
  for (const rawRule of rules || []) {
    const parsed = parseTrustedRule(rawRule);
    if (!parsed.ok) continue;
    const r = parsed.rule;
    if (r.family !== target.family) continue;
    if (r.prefix === 0) return true;
    if (r.family === 4) {
      const mask = (0xffffffff << (32 - r.prefix)) >>> 0;
      if ((target.v4 & mask) === (r.net & mask)) return true;
      continue;
    }
    const shift = BigInt(128 - r.prefix);
    if (target.v6 >> shift === r.net >> shift) return true;
  }
  return false;
}

module.exports = {
  normalizeIp,
  ipv4ToUint32,
  ipv6ToBigInt,
  parseIpAddress,
  parseTrustedRule,
  auditTrustedProxies,
  ipMatchesTrusted,
};
