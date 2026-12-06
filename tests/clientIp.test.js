'use strict';

// 客户端 IP 解析：唯一权威来源是 nginx 用 `$remote_addr` 覆写的 CF-Connecting-IP。
//
// 两条被锁死的性质：
//   1) 环回不再隐式可信 —— 本机进程同样能伪造转发头，必须显式列进 trustedProxies；
//   2) CF-Connecting-IP 优先于 X-Real-IP / X-Forwarded-For，且必须是单个 IP 字面量
//      （逗号多值、域名、带端口一律丢弃，退回下一级或 socket IP）。

const test = require('node:test');
const assert = require('node:assert/strict');

const { getClientIp } = require('../src/app');

const req = (headers = {}, socketIp = '127.0.0.1') => ({
  headers,
  socket: { remoteAddress: socketIp },
});

const trusted = (extra = {}) => ({
  trustProxyHeaders: true,
  trustProxyHops: 1,
  trustedProxies: ['127.0.0.1'],
  ...extra,
});

test('AUDIT-LOCK-9a: 环回对端不在白名单时不得采信任何转发头', () => {
  assert.equal(
    getClientIp(req({ 'cf-connecting-ip': '203.0.113.9', 'x-forwarded-for': '1.1.1.1' }), {
      trustProxyHeaders: true,
      trustProxyHops: 1,
      trustedProxies: ['172.16.0.0/12'],
    }),
    '127.0.0.1',
    'loopback peer must not be trusted without an explicit allowlist entry'
  );
  // 显式列进白名单后才生效
  assert.equal(
    getClientIp(req({ 'cf-connecting-ip': '203.0.113.9' }), trusted()),
    '203.0.113.9'
  );
});

test('AUDIT-LOCK-9b: CF-Connecting-IP 优先于 XFF / X-Real-IP，且只接受单个 IP 字面量', () => {
  assert.equal(
    getClientIp(
      req({ 'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }),
      trusted({ trustXRealIp: true })
    ),
    '203.0.113.9',
    'CF-Connecting-IP must win over X-Real-IP and X-Forwarded-For'
  );
  // 非法值必须被丢弃并回落到 XFF，而不是当成限流 key
  for (const bad of ['evil.example.com', '203.0.113.9, 10.0.0.1', '203.0.113.9:443', '']) {
    assert.equal(
      getClientIp(
        req({ 'cf-connecting-ip': bad, 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }),
        trusted()
      ),
      '203.0.113.7',
      `must ignore invalid CF-Connecting-IP: ${JSON.stringify(bad)}`
    );
  }
  // IPv4-mapped 与裸 IPv4 共用同一个桶
  assert.equal(getClientIp(req({ 'cf-connecting-ip': '::ffff:203.0.113.9' }), trusted()), '203.0.113.9');
});

test('AUDIT-LOCK-9c: XFF / X-Real-IP 回退分支同样拒绝非法字面量', () => {
  // 垃圾值不能各自成为一个锁定桶 —— 否则轮换垃圾值就能绕开管理员口令的渐进锁定
  for (const bad of ['garbage', '203.0.113.9:443', 'evil.example.com']) {
    assert.equal(
      getClientIp(req({ 'x-forwarded-for': bad }), trusted()),
      '127.0.0.1',
      `non-IP XFF hop must not become a lock key: ${JSON.stringify(bad)}`
    );
    assert.equal(
      getClientIp(req({ 'x-real-ip': bad }), trusted({ trustXRealIp: true })),
      '127.0.0.1',
      `non-IP X-Real-IP must not become a lock key: ${JSON.stringify(bad)}`
    );
  }
  // 合法值照常采信，IPv6 也一样
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 2001:db8::1' }), trusted()), '2001:db8::1');
  assert.equal(getClientIp(req({ 'x-real-ip': '198.51.100.4' }), trusted({ trustXRealIp: true })), '198.51.100.4');
});
