# git-gateway (`v3.4.10`)

[![CI](https://github.com/Hana-ame/git-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Hana-ame/git-gateway/actions/workflows/ci.yml)

零第三方依赖的纯 Node.js（`>=18`）受控 Git 协作网关：提供只读 Git Smart-HTTP 克隆代理、防 CI 投毒的受限 Patch 提交、自动建/复用 PR、脱敏 CI 日志拉取与内置 `/admin` 控制台。

## 核心工作流

```text
AI Agent
  ├─ GET  /<owner>/<repo>              → 引导说明 + TODO 快照（Markdown / ?format=json）
  ├─ GET  /<owner>/<repo>/todo         → 实时 TODO
  ├─ git clone /<owner>/<repo>.git     → 只读 Smart-HTTP（git-receive-pack 恒 403）
  ├─ POST /<owner>/<repo>/patches      → 校验路径 → 隔离 worktree → 推 <nickname>/<base_branch> → 开/复用 PR
  ├─ GET  /<owner>/<repo>/prs/<n>/ci   → 聚合 CI 状态
  └─ GET  /<owner>/<repo>/prs/<n>/logs → 脱敏失败日志（?tail=200）
```

## 路由与鉴权

- **公开只读**：`/<owner>`、`/health`、`/repos`、`/<repo>`、`/<repo>/todo`、只读 Smart-HTTP、`/<repo>/prs*`、`/<repo>/actions/jobs/<id>/logs`。
- **Patch 提交**：`POST /<repo>/patches`（配置 `GITGW_PATCH_KEYS` / `GITGW_PATCH_KEYS_FILE` / `GITGW_PATCH_API_KEY` 后需 `X-Patch-Key` 或 `Bearer`；设 `GITGW_PATCH_AUTH_REQUIRED=true` 可 fail-closed）。
  - 注意：`GITGW_PATCH_KEYS` 行内格式必须为 `nickname:key` / `nickname=key` 逗号分隔或 JSON，裸字符串会在启动时报错退出。
- **管理员面**：`/admin` HTML 外壳公开；`GET/PUT /admin/prompt`、`/admin/<repo>/prompt`、`/admin/<repo>/todo` 需 `GITGW_ADMIN_TOKEN`（内置渐进式 IP 锁定：4/5/6+ 次失败分别锁 60s/300s/900s）。

## 防 CI 投毒与环境变量

- 应用前与 `git diff-tree` 双层拦截 `.github/workflows/**`、`.github/actions/**`、`.gitmodules`、`.git/hooks/**`、`.git/config`、`.gitattributes`、`.lfsconfig` 与 `120000` 符号链接逃逸（可通过 `GITGW_BLOCKED_PATCH_PATHS` 扩展）。
- 全部环境变量统一 `GITGW_*` 前缀（旧无前缀变量不再读取）。GitHub 凭据优先级：`GITGW_GH_TOKEN` > `~/.config/gh/hosts.yml`（纯 Node 解析）> `gh` CLI。
- 数据持久化：`GITGW_CONTENT_DIR` 原子写保存 Prompt/TODO；bare 裸仓与 worktree 存放在 `GITGW_CACHE_DIR` / `GITGW_TEMP_DIR`。

## 快速启动与测试

```bash
export GITGW_ADMIN_TOKEN="$(openssl rand -hex 32)"
export GITGW_REPO_RULES_FILE="./repos.txt"
node index.js          # 默认监听 :8000

npm test               # 端到端与安全测试
npm run test:mutation  # 安全变异校验（如存在）
```

> 在 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 中由 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)（`:8787`）内置反代直接按 `/<ATLAS_GIT_OWNER>/*` 零前缀转发，无需 Nginx。更多部署示例见 [`DEPLOY.md`](DEPLOY.md) 与 [`changelog/`](changelog/)。
