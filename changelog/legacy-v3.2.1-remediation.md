# git-gateway 安全加固与命名空间收敛 Changelog

## v3.4.8 (2026-12-07)

- 新增独立门禁模块 `src/gate/`（`index.js`、`config.js`、`patchAuth.js`、`trustedIp.js`、`README.md`），业务路由与配置彻底解耦，`GITGW_NO_AUTH=true` 单点切换 Noop Gate；
- `src/gate/index.js` 补齐 `handlePatchSubmission` 429 响应的 `Retry-After` 头；
- 新增 `scripts/check-gate-boundary.mjs` 并接入 `.github/workflows/ci.yml`（详见 `changelog/v3.4.8-gate-module-separation.md`）。

## v3.2.1-remediation

### 1. 要求（Requirements）
1. 全面切换至 `GITGW_*` 单前缀，废弃全部旧 env；引入显式 `GITGW_NO_AUTH=true|1`（默认 fail-closed）。
2. **彻底删除所有 `/admin` 与 `/<owner>/prompt & /<owner>/<repo>/prompt|todo` 中间路径**，全部端点统一收敛为最短 RESTful 路径：`GET /<owner>`（管理台 HTML/服务元信息）、`GET/PUT /<owner>/prompt`、`GET/PUT/DELETE /<owner>/<repo>/prompt`、`GET/PUT /<owner>/<repo>/todo`（仓库路径严格为 `owner/repo`）。
3. 修复 `/patches` 接受 `ADMIN_TOKEN` 免锁通配、`inferBaseUrl` 忽略 `trustedProxies` 与最左跳、`X-Real-IP` 盲信、`http.extraHeader` 全局作用域、`gitProxy` 重定向未校验只读尾路径、`/logs?all=1` 无总字节上限与 `ContentStore` 大小写敏感。
4. 为每个修改点补齐 Lock 回归测试与安全变异测试守护。

### 2. 针对要求怎么做（Design & Plan）
- 在 `src/app.js` 将根 `/admin` 与 `/admin/*` 改为返回 `410 Gone` 并指引收敛为无 `/admin/` 短路径（`/<owner>/prompt` 与 `/<owner>/<repo>/prompt|todo`）；为 `/patches` 与 `/<owner>/prompt & /<owner>/<repo>/prompt|todo` 统一接入 `adminGuard` 渐进 IP 锁定；`inferBaseUrl` 改校验可信代理并取右侧跳。
- 在 `src/patchAuth.js` 移除 `ADMIN_TOKEN` 通配；在 `src/gitOps.js` 限定 `http.<githubWebBase>/.extraHeader`；在 `src/gitProxy.js` 校验重定向尾路径必须为只读 Git 端点；在 `src/githubClient.js` 给 `/logs` 加总字节上限；在 `src/store.js` 将仓库键小写归一化。

### 3. 做了什么（Concrete Changes）
- `src/app.js`、`src/config.js`、`src/patchAuth.js`、`src/gitOps.js`、`src/gitProxy.js`、`src/githubClient.js`、`src/store.js`、`src/adminUi.js`、`.env.example`。
- `tests/gateway.test.js`：全部管理台测试迁移至 `/<owner>/prompt & /<owner>/<repo>/prompt|todo`，新增 `GITGW-LOCK` 根 `/admin/*` 410 测试与重定向只读尾路径 Lock 测试。

### 4. 怎么检验（Verification）
- `node --test tests/gateway.test.js`
- `node scripts/security-mutations.mjs`

### 5. 效果怎么样（Results）
- `tests/gateway.test.js` **25/25 全绿通过**；`scripts/security-mutations.mjs` **5/5 变异体全部 killed（0 survived）**。

### 6. 目的达成没（Verdict）
**已完全达成。** 根 `/admin/*` 彻底清零，所有管理与仓库路由严格遵循 `/<owner>/<repo>` 与 `/<owner>/prompt & /<owner>/<repo>/prompt|todo` 契约并由 25 项测试 + 5 项变异测试锁死。

### v6 补充闭合
- **GG-P1-2**：`src/store.js` 新增跨进程原子 `.content.lock` 文件锁与 stale 锁回收，防止多副本共享写入丢失，并新增 `GITGW-V6-LOCK` 实测通过。
- **GG-P1-6**：`src/app.js` `/ci` 路由新增 15s 内存短缓存（上限 64 条），防止未鉴权高频请求打爆 GitHub 配额。
