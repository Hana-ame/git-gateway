// tests/helpers/gatewayFixture.js — Shared imports & test harness for git-gateway
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { Settings, DEFAULT_BLOCKED_PATHS } = require('../src/config');
const { createGatewayServer } = require('../src/app');
const { decodeGitCQuoted, extractTouchedPaths } = require('../src/gitOps');

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// 降级必须能解释原因：/health 的 content_store 一旦 degraded=true，就必须同时给出
// degraded_reason，否则运维只看到 mode=memory，无法区分「没配目录」和「目录不可写」。
// v3.3.0 的 health 白名单一度把 degraded_reason / last_error 漏掉，CI 的 Docker
// smoke 步骤（断言 degraded mode must explain why）因此恒红。
