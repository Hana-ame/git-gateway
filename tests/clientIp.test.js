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
    getClientIp(req({ 'cf-connecting-ip': '203.0.113.9' }), trusted({ trustCfConnectingIp: true })),
    '203.0.113.9'
  );
});

test('AUDIT-LOCK-9b: CF-Connecting-IP 优先于 XFF / X-Real-IP，且只接受单个 IP 字面量', () => {
  assert.equal(
    getClientIp(
      req({ 'cf-connecting-ip': '203.0.113.9', 'x-real-ip': '198.51.100.1', 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }),
      trusted({ trustXRealIp: true, trustCfConnectingIp: true })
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
  assert.equal(getClientIp(req({ 'cf-connecting-ip': '::ffff:203.0.113.9' }), trusted({ trustCfConnectingIp: true })), '203.0.113.9');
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

test('AUDIT-LOCK-9d: trustedProxies 支持 IPv6 CIDR，按 128 位前缀而非 32 位截断', () => {
  // /64 是容器与主机最常见的一档。旧的 `prefix > 32 → continue` 让 IPv6 白名单永远不命中，
  // 一旦按 IPv6 部署，代理对端就不再被信任，转发头整条被丢弃。
  const withV6 = (list) => trusted({ trustedProxies: list });
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '2001:db8:1:2::5'), withV6(['2001:db8:1:2::/64'])),
    '203.0.113.7',
    'peer inside the allowlisted /64 must be trusted'
  );
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '2001:db8:1:3::5'), withV6(['2001:db8:1:2::/64'])),
    '2001:db8:1:3::5',
    'peer outside the allowlisted /64 must fall back to the socket IP'
  );
  // 压缩与非压缩写法等价；非 8 对齐前缀（ULA /7）同样生效
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '2001:0db8:0000:0000:0000:0000:0000:0005'), withV6(['2001:db8::/32'])),
    '203.0.113.7'
  );
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, 'fd12:3456::1'), withV6(['fc00::/7'])), '203.0.113.7');
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, 'fec0::1'), withV6(['fc00::/7'])), 'fec0::1');
  // 地址族不相通：任何一侧的「全零前缀」都不能跨族放行
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '2001:db8::1'), withV6(['0.0.0.0/0'])), '2001:db8::1');
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '10.0.0.5'), withV6(['::/0'])), '10.0.0.5');
  // 跨族前缀与越界前缀按非法配置丢弃
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '10.0.0.5'), withV6(['10.0.0.0/64'])), '10.0.0.5');
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '2001:db8::1'), withV6(['2001:db8::/129'])), '2001:db8::1');
  // IPv4-mapped 的十六进制形态必须折叠回 IPv4
  assert.equal(
    getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '::ffff:ac12:5'), withV6(['172.16.0.0/12'])),
    '203.0.113.7'
  );
  // 这不是「环回隐式可信」：白名单里没有的环回仍然不放水
  assert.equal(getClientIp(req({ 'x-forwarded-for': '1.1.1.1, 203.0.113.7' }, '::1'), withV6(['fd00::/8'])), '::1');
});

test('AUDIT-LOCK-9e: auditTrustedProxies 挑出非法条目与「信任所有对端」的条目', () => {
  const { auditTrustedProxies } = require('../src/trustedIp');
  const audit = auditTrustedProxies([
    '172.16.0.0/12',
    ' 2001:db8::/32 ',
    '127.0.0.1',
    'localhost', // 域名不是 IP 字面量
    '10.0.0.0/64', // IPv4 写了 IPv6 的前缀长度
    'fd00::/129', // 前缀越界
    '1.2.3.256/24', // 非法八位组
    '::ffff:1.2.3.4/128', // 折叠成 v4 后 /128 越界
    '10.0.0.0/8x', // 前缀不是数字
    '0.0.0.0/0',
    '::/0',
    '   ',
  ]);
  assert.deepEqual(audit.valid, ['172.16.0.0/12', '2001:db8::/32', '127.0.0.1', '0.0.0.0/0', '::/0']);
  assert.deepEqual(audit.open, ['0.0.0.0/0', '::/0']);
  assert.deepEqual(
    audit.invalid.map((i) => i.rule),
    ['localhost', '10.0.0.0/64', 'fd00::/129', '1.2.3.256/24', '::ffff:1.2.3.4/128', '10.0.0.0/8x']
  );
  // 原因要能直接照着改：说清是族不对、越界，还是写法有问题
  assert.match(audit.invalid[0].reason, /不是 IP 字面量/);
  assert.match(audit.invalid[1].reason, /IPv4.*\/32/s);
  assert.match(audit.invalid[2].reason, /\/128/);
  assert.match(audit.invalid[4].reason, /mapped|点分/);
  assert.match(audit.invalid[5].reason, /前缀/);
});

test('AUDIT-LOCK-9f: 白名单写错在启动警告里点名，而不是运行期静默', () => {
  const { Settings } = require('../src/config');
  const base = { adminToken: 'strong-random-token-123456', useGhCli: false, trustProxyHeaders: true };
  const broken = new Settings({ ...base, trustedProxies: ['localhost', '10.0.0.0/64'] });
  const check = broken.validateStartup();
  assert.equal(check.ok, true);
  assert.match(check.warning, /「localhost」不会生效/);
  assert.match(check.warning, /「10\.0\.0\.0\/64」不会生效/);
  // 全部非法等价于白名单为空：必须额外提示「没有对端被授权」
  assert.match(check.warning, /全部非法/);
  assert.match(check.warning, /没有对端被授权/);
  // 前缀 0 是另一种「写了但过头」：单独点出来
  const wide = new Settings({ ...base, trustedProxies: ['0.0.0.0/0'] });
  assert.match(wide.validateStartup().warning, /匹配所有对端/);
  // 合法配置不产生噪音
  const clean = new Settings({ ...base, trustedProxies: ['172.16.0.0/12', '2001:db8::/32'] });
  assert.equal(clean.validateStartup().warning, null);
});
