#!/usr/bin/env node
// Strict mechanical gate/feature boundary check for git-gateway.
import fs from 'node:fs';
import path from 'node:path';

const checks = [
  { file: 'src/app.js', forbidden: [/\bsafeTokenEqual\b/, /\bcreateAdminAuthGuard\b/, /\bpatchAuthGuard\b/, /\badminGuard\b/, /\bRetry-After\b/, /settings\.noAuth/, /settings\.adminToken/] },
  { file: 'src/config.js', forbidden: [/GITGW_NO_AUTH/, /GITGW_ADMIN_TOKEN/, /GITGW_TRUSTED_PROXIES/, /GITGW_PATCH_API_KEY/, /GITGW_PATCH_KEYS/] },
  { file: 'src/gitOps.js', forbidden: [/GITGW_NO_AUTH/, /GITGW_ADMIN_TOKEN/] },
  { file: 'src/gitProxy.js', forbidden: [/GITGW_NO_AUTH/, /GITGW_ADMIN_TOKEN/] },
];

const violations = [];
for (const { file, forbidden } of checks) {
  const lines = fs.readFileSync(path.join(process.cwd(), file), 'utf8').split(/\r?\n/);
  lines.forEach((line, idx) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*')) return;
    for (const re of forbidden) {
      if (re.test(line)) violations.push(`${file}:${idx + 1} matches ${re}`);
    }
  });
}
if (violations.length > 0) {
  console.error('✗ Gate boundary violation outside src/gate/:');
  for (const v of violations) console.error('  -', v);
  process.exit(1);
}
console.log('✓ git-gateway strict gate/feature boundary check passed (0 violations).');
