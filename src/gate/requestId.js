'use strict';

const crypto = require('node:crypto');

const SAFE_REQ_ID_RE = /^[A-Za-z0-9._-]{4,64}$/;

function resolveAtlasRequestId(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (SAFE_REQ_ID_RE.test(s)) return s;
  return crypto.randomBytes(8).toString('hex');
}

function attachRequestIdAndGateAudit(req, res, { service = 'git-gateway', noAuth = false } = {}) {
  const requestId = resolveAtlasRequestId(req.headers && req.headers['x-atlas-request-id']);
  req.atlasRequestId = requestId;
  res.setHeader('X-Atlas-Request-Id', requestId);
  res.on('finish', () => {
    if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429) {
      const entry = {
        ts: new Date().toISOString(),
        service,
        event: 'gate_deny',
        requestId,
        method: req.method || 'GET',
        path: String(req.url || '/').split('?')[0],
        status: res.statusCode,
        noAuth: Boolean(noAuth),
      };
      console.warn(`[gate-audit] ${JSON.stringify(entry)}`);
    }
  });
  return requestId;
}

module.exports = {
  resolveAtlasRequestId,
  attachRequestIdAndGateAudit,
};
