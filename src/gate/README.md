# `src/gate` — Git Gateway 权限门禁模块

本目录承载 `git-gateway` 的全部管理员鉴权、补丁提交鉴权、可信代理 IP 解析与渐进失败锁定逻辑。**`src/gate/` 之外的 `app.js`、`gitOps.js`、`gitProxy.js`、`githubClient.js`、`store.js` 只负责业务功能。**

## 一键关闭开关

| 环境变量 | 生效值 | 行为 |
| --- | --- | --- |
| `GITGW_NO_AUTH` | `true` / `1` | 整块卸载门禁：`createGitGate()` 返回 Noop 实现，`checkAdmin` 与 `checkPatch` 直接返回 `{ ok: true, mode: 'no_auth' }`，不初始化锁定表（仅用于 CI / 本地自测）。 |

## 导出接口（`index.js`）

- `createGitGate(settings)`：创建独立门禁实例，内部持有相互隔离的 `adminGuard` 与 `patchAuthGuard`（30 分钟归零窗口，第 4/5/6 次失败分别锁定 60/300/900s，两类接口的 `429` 响应均统一返回 `Retry-After` 头）：
  - `gate.checkAdmin(req)` → `{ ok, status?, headers, error?, mode? }`
  - `gate.checkPatch(req, owner, repo)` → `{ ok, status?, headers, error?, detail?, mode?, nickname? }`
- `getClientIp(req, settings)` / `parseIpLiteral(value)`：仅当对端 socket IP 命中 `GITGW_TRUSTED_PROXIES` 时按 `CF-Connecting-IP` →（可选 `X-Real-IP`）→ `X-Forwarded-For` 解析合法 IP 字面量，非法值一律回退 socket IP。
- `createAuthLockoutGuard()` / `verifyAdmin()`：供单测与复用场景直接调用。

## 关联环境变量（全部归属本模块）

- 总开关：`GITGW_NO_AUTH`（默认 `false`）
- 管理员与贡献者密钥：`GITGW_ADMIN_TOKEN`、`GITGW_PATCH_API_KEY`、`GITGW_PATCH_KEYS`、`GITGW_PATCH_KEYS_FILE`、`GITGW_PATCH_AUTH_REQUIRED`
- 代理信任：`GITGW_TRUST_PROXY`、`GITGW_TRUST_PROXY_HOPS`、`GITGW_TRUSTED_PROXIES`、`GITGW_TRUST_X_REAL_IP`

## 边界约束

- 本体仓库与执行安全底线（仓库白名单 `repos.txt`、只读 clone 代理阻断 `git-receive-pack`、`git diff-tree` 防 `.github/workflows` / symlink / gitlink 投毒、日志重定向 SSRF 校验）留在本体模块，不受 `GITGW_NO_AUTH` 关闭。
