#!/usr/bin/env node
// index.js — Zero-dependency Node.js entrypoint for git-gateway
'use strict';

const { Settings } = require('./src/config');
const { createGatewayServer } = require('./src/app');

function parseCliArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--host' && argv[i + 1]) {
      out.host = argv[++i];
    } else if (argv[i] === '--port' && argv[i + 1]) {
      const rawPort = argv[++i];
      if (!/^\d+$/.test(rawPort)) {
        throw new Error(`Invalid --port value: '${rawPort}'`);
      }
      const parsed = Number.parseInt(rawPort, 10);
      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 65535) {
        throw new Error(`Invalid --port value (must be 1-65535): '${rawPort}'`);
      }
      out.port = parsed;
    }
  }
  return out;
}

function validateStartup(settings) {
  return settings.validateStartup();
}

if (require.main === module) {
  const overrides = parseCliArgs(process.argv);
  const settings = new Settings(overrides);
  try {
    const check = validateStartup(settings);
    if (check.warning) {
      console.warn(check.warning);
    }
  } catch (err) {
    console.error(`[git-gateway] FATAL: ${err.message}`);
    process.exit(1);
  }
  const server = createGatewayServer(settings);

  server.listen(settings.port, settings.host, () => {
    console.log(
      `[git-gateway] Node.js server listening on http://${settings.host}:${settings.port} ` +
        `(rules=${settings.activeRules().length}, token=${settings.tokenSource()})`
    );
  });

  let shuttingDown = false;
  function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[git-gateway] received ${signal}, shutting down...`);
    server.close(() => process.exit(0));
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    setTimeout(() => process.exit(1), 8000).unref();
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

module.exports = { parseCliArgs, validateStartup };
