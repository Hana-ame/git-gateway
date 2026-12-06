'use strict';

// AUDIT-LOCK-8: 两条只会在"异常输入/异常现场"才暴露的边界。
//
// 发现背景（2026-12 审计）：
//   a) isPrivateOrMetadataHost 对 ::ffff: 前缀只做 net.isIP(mapped) === 4 判断，
//      但 Node 的 new URL('https://[::ffff:127.0.0.1]/').hostname 会把点分十进制
//      规范化成十六进制 [::ffff:7f00:1]，net.isIP('7f00:1') 返回 0，于是回环/NAT64/
//      6to4 全部被判成"公网"。现改为 128-bit 解析：内嵌形式按语义拆回 IPv4 再判，
//      其余用带长度前缀表（/7、/10、/8）匹配，最后以 ::/64 兜底 fail-closed。
//   b) _tryAcquireLockOnce 在 openSync('wx') 成功后直接 writeFileSync，磁盘满时
//      异常会泄漏 fd 并留下空 .content.lock，要等 15s 过期回收。
//
// 回归signature：把 isPrivateOrMetadataHost 退回前缀判断、或去掉 _tryAcquireLockOnce
// 的 try/catch，本文件立刻红。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('AUDIT-LOCK-8a: IPv4-mapped / NAT64 / 6to4 / IPv4-compatible 都不得被当成公网', () => {
  const { isPrivateOrMetadataHost } = require('../src/githubClient');

  const mustBlock = [
    // Node URL 规范化后的十六进制 IPv4-mapped（本次审计的起点）
    '::ffff:7f00:1',
    '[::ffff:7f00:1]',
    '::ffff:a9fe:a9fe', // 169.254.169.254 云元数据
    '::ffff:a00:1', // 10.0.0.1
    '::ffff:c0a8:101', // 192.168.1.1
    // 点分十进制形式
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    // IPv4-compatible / 未指定 / 回环
    '::',
    '::1',
    '::127.0.0.1',
    // IPv4-translated（RFC 6052 ::ffff:0:0:0/96）：旧实现只认 ::ffff:0:0/96，
    // 这一类掉进空白区被判成公网，现在由 ::/64 兜底一律拦
    '::ffff:0:127.0.0.1',
    '::ffff:0:a9fe:a9fe',
    // NAT64 well-known prefix
    '64:ff9b::7f00:1',
    '64:ff9b::a9fe:a9fe',
    // NAT64 local-use（RFC 8215 64:ff9b:1::/48）：只在站点内可路由，不是公网
    '64:ff9b:1::7f00:1',
    '64:ff9b:1::a9fe:a9fe',
    // 6to4 内嵌私网
    '2002:7f00:1::',
    '2002:a9fe:a9fe::',
    // ULA / link-local / multicast
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0', // 带 zone id，Node isIP 认为合法
    'febf::1',
    'ff02::1',
    // 完整展开形式（不带 :: 压缩）
    '0:0:0:0:0:ffff:7f00:1',
    '::FFFF:7F00:1', // 大小写混写
  ];
  for (const host of mustBlock) {
    assert.equal(isPrivateOrMetadataHost(host), true, `${host} 必须被判定为私有/元数据地址`);
  }

  const mustAllow = [
    '2606:4700:4700::1111', // Cloudflare DNS，公网
    '2002:0808:0808::', // 6to4 内嵌 8.8.8.8，公网
    '64:ff9b::808:808', // NAT64 内嵌 8.8.8.8，公网
    '::ffff:8.8.8.8',
    'github.com',
  ];
  for (const host of mustAllow) {
    assert.equal(isPrivateOrMetadataHost(host), false, `${host} 不应被误判为私有地址`);
  }

  // 非法 IP 字面量（net.isIP 为 0）会按域名处理，由 isAllowedLogRedirectUrl 的
  // 后缀白名单兜底，这里只钉住"合法 IPv6 但解析失败"必须 fail-closed 的意图。
  assert.equal(isPrivateOrMetadataHost('fe80::1%eth0'), true);
});

test('AUDIT-LOCK-8b: 写锁内容失败时立即回收 fd 与空锁文件', () => {
  const { ContentStore } = require('../src/store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgw-lock-'));
  try {
    const store = new ContentStore(dir);
    const lockPath = path.join(dir, '.content.lock');

    const realWrite = fs.writeFileSync;
    const realClose = fs.closeSync;
    const closedFds = [];
    fs.writeFileSync = () => {
      const err = new Error('ENOSPC: no space left on device, write');
      err.code = 'ENOSPC';
      throw err;
    };
    fs.closeSync = (fd) => {
      closedFds.push(fd);
      return realClose(fd);
    };

    try {
      assert.throws(
        () => store._tryAcquireLockOnce(lockPath),
        /ENOSPC/,
        '写锁内容失败必须向上抛，而不是静默留下僵尸锁'
      );
    } finally {
      fs.writeFileSync = realWrite;
      fs.closeSync = realClose;
    }

    assert.equal(closedFds.length, 1, '失败路径必须 closeSync 恰好一次（否则 fd 泄漏）');
    assert.equal(fs.existsSync(lockPath), false, '失败路径必须 unlink 空锁文件');

    // 失败后必须还能正常拿到锁（没有残留状态拖住后续写入）
    const handle = store._tryAcquireLockOnce(lockPath);
    assert.ok(handle && typeof handle.lockFd === 'number');
    store._releaseFileLock(lockPath, handle.lockFd, handle.myIno);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
