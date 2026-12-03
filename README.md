# git-gateway — 零权限 AI Agent 众包中转网关（v3.4.0）

[![CI](https://github.com/Hana-ame/git-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Hana-ame/git-gateway/actions/workflows/ci.yml)

**git-gateway** 面向「**个人账号建库 + 对外零写权限 + 外部 AI Agent 通过阅读单个 URL 自助协作**」场景，采用 **100% 零第三方依赖的纯 Node.js（`>=18`）**实现（内置 `http` / `fetch` / `node:test`，无需 Python 或 `node_modules`），提供只读 Git Smart-HTTP 克隆代理、防 CI 投毒的受限 Patch 提交、自动建/复用 PR、脱敏 CI 日志拉取与内置 `/admin` Web 控制台。

> 原 Python 实现已归档至 `python` 分支，`main` 分支仅保留纯 Node.js 运行时。

## 核心工作流

```text
外部 AI Agent（零凭据）
  ├─ 1. GET  https://proxy.com/<repo_path>              → 读取引导说明（要求先设 nickname）+ TODO 快照
  ├─ 2. GET  https://proxy.com/<repo_path>/todo         → 读取最新 TODO 列表
  ├─ 3. git clone https://github.com/<owner>/<repo>.git → 优先直连 GitHub；不通则自动降级：
  │     git clone https://proxy.com/<repo_path>.git     → 只读 Clone Proxy（彻底封死 git push）
  ├─ 4. POST https://proxy.com/<repo_path>/patches      → 提交 Patch + nickname + base_branch
  │     └─ 校验安全路径 → 隔离 Worktree 应用 → 推送 <nickname>/<base_branch> → 自动建/复用 PR
  ├─ 5. GET  https://proxy.com/<repo_path>/prs/<n>/ci   → 查询 PR 的 CI/CD 聚合状态与失败 Job 列表
  └─ 6. GET  https://proxy.com/<repo_path>/prs/<n>/logs → 拉取去 ANSI 后的真实失败日志，修复后重提 Patch
```

## 核心架构与安全特性

1. **彻底封死 `git-receive-pack`（只读克隆代理）**：杜绝匿名任意建分支、删分支或 force-push；所有写入必须经 `POST /<repo_path>/patches` 并由服务端强制锁定在 `<nickname>/<base_branch>` 命名空间下。
2. **显式 `base_branch` 与无冲突二次修复**：
   * 无论提交 `git diff` 还是 `git format-patch --base=<sha>`，均须显式传入 `base_branch` 以确定目标分支 `<nickname>/<base_branch>` 与 PR 合并目标。
   * 当目标分支已存在时，网关优先增量应用；若 Agent 提交的是基于 `base_branch` 重新生成的全量 diff，网关会自动在 `base_branch` 上应用并用 `git commit-tree -p <old_tip>` 生成严格 **fast-forward** 提交（永不 force-push，自动复用原 PR 并重跑 CI）。
3. **防 CI 投毒与隔离 Worktree**：
   * 在应用前与 `git diff-tree` 复检两层严格拦截直接工作流篡改（`.github/workflows/**`、`.github/actions/**`）、**间接 CI 执行面**（`.gitmodules`、`.git/hooks/**`、`.git/config`、`.gitattributes`、`.lfsconfig`）以及 `mode 120000` 符号链接逃逸。
   * 可通过 `GITGW_BLOCKED_PATCH_PATHS` 追加黑名单（默认 `GITGW_BLOCKED_PATCH_PATHS_MODE=extend`，防止配置笔误削弱默认防线；设为 `replace` 才整体替换）。
   * 每次提交在临时 Worktree 中执行，失败不污染本地状态。
   * 建议同时在上游 GitHub 仓库启用默认只读 `GITHUB_TOKEN` 与最小化 `permissions:` 声明，构成完整纵深防御。（这里的 `GITHUB_TOKEN` 是 GitHub Actions 自带令牌，与网关自身的 `GITGW_GH_TOKEN` 无关。）
4. **内置 `/admin` 控制台与持久化配置**：支持通过可视化页面或 API 热更新全局/单库 Prompt 与 TODO 列表；数据以原子写 + `flock` 锁持久化至 `GITGW_CONTENT_DIR`，服务重启或容器重建后保留。
5. **脱敏 CI 日志拉取**：通过 GitHub REST API 拉取失败 Job 真实日志（安全处理 302 跳转，不向外部 Blob 泄露 Token），自动清除 ANSI 转义符并支持 `?tail=200`。

> **v3.3.0 破坏性变更**：所有环境变量统一为 `GITGW_*` 前缀。旧的 unprefixed 名称（`ADMIN_TOKEN`、`GATEWAY_PORT`、`CONTENT_DIR`…）**一律不再读取**，升级时必须同步改名，否则会因 `GITGW_ADMIN_TOKEN` 为空而在启动期 fail-closed 退出。完整对照见 [`.env.example`](.env.example)。

## GitHub 认证方式

网关按以下优先级解析 GitHub 凭据（无需在容器中安装 `gh` 也可纯 Node 解析 `hosts.yml`）：

| 方式 | 说明 |
| --- | --- |
| **环境变量 Token** | 在 `.env` 中显式设置 `GITGW_GH_TOKEN`（优先级最高，也可配合 `GITGW_USE_GH_CLI=false`）。历史上直接读 `GITHUB_TOKEN` / `GH_TOKEN` 的行为已废弃，这两个名字现在**不再被识别** |
| **宿主 `gh` OAuth `hosts.yml`** | 纯 Node 自动读取 `GITGW_GH_CONFIG_DIR`（默认 `~/.config/gh`，Windows 为 `%APPDATA%\GitHub CLI`）下的 `hosts.yml`；Docker 默认只读挂载 `~/.config/gh` 到容器内，`/health` 上报 `github_token_source: "gh_hosts_yml"` |
| **宿主机 `gh` CLI** | 启动时调用 `GITGW_GH_CLI_PATH`（默认 `gh`）的 `auth token` 并缓存（兼容 Windows `.cmd` / `.bat`），`/health` 上报 `github_token_source: "gh_cli"` |

`GITGW_ADMIN_TOKEN` 建议使用 `openssl rand -hex 32` 生成；启动期会校验「非空、不以 `change-me-` 开头、长度 ≥ 16」，不满足直接退出（CI 自测可显式设 `GITGW_NO_AUTH=true` 绕过）。

## 数据持久化边界

| 数据类型 | 存储位置 | 重启后 |
| --- | --- | --- |
| Git bare clone / Worktree / Patch | 系统临时目录（`GITGW_TEMP_DIR`），请求结束即清理 | 不保留 |
| Admin 配置的 Prompt / TODO | `GITGW_CONTENT_DIR`（原子写 + `flock` 锁） | **保留** |

可通过 `curl -s http://127.0.0.1:8000/health` 检查 `content_store.mode`（正常应为 `"file"`；若回退为 `"memory"` 说明 `GITGW_CONTENT_DIR` 不可写）。

## 快速启动（Node.js ≥ 18，零依赖）

```bash
# 1. 确保已登录 gh CLI（或设置 GITGW_GH_TOKEN）
gh auth login

# 2. 配置核心环境变量并启动
export GITGW_ADMIN_TOKEN="$(openssl rand -hex 32)"
export GITGW_PUBLIC_URL="https://proxy.com"
export GITGW_REPO_RULES_FILE="./repos.txt"    # gitignore 风格白名单，支持热重载
export GITGW_REPO_ALIASES="path/to/repo=Hana-ame/repo"

node index.js
```

更多 Docker、Nginx / Caddy 反代与 systemd 部署示例见 [`DEPLOY.md`](DEPLOY.md) 与 [`deploy/`](deploy/)。

## API 端点一览

### 公开端点（Agent 零凭据调用）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/<repo_path>` | Agent 引导页（通用说明 + TODO 快照；默认 Markdown，`?format=json` 返回 JSON） |
| `GET` | `/<repo_path>/todo` | 仓库 TODO 列表（默认 Markdown，`?format=json` 返回 JSON） |
| `GET` / `POST` | `/<repo_path>[.git]/info/refs`、`git-upload-pack` | 只读 Git Smart-HTTP Clone 代理（`git-receive-pack` 恒 `403`） |
| `POST` | `/<repo_path>/patches` | 提交 Patch（raw body + query 或 JSON），推送 `<nickname>/<base_branch>` 并开/复用 PR |
| `GET` | `/<repo_path>/prs` | 列出 PR（支持 `?nickname=&base_branch=&state=open\|closed\|all`） |
| `GET` | `/<repo_path>/prs/<n>/ci` | 查询 PR 聚合 CI 状态（`passed`/`failed`/`running`/`none`）与失败 Job 列表 |
| `GET` | `/<repo_path>/prs/<n>/logs` | 拉取 PR 失败 Job 真实日志（默认纯文本，支持 `?tail=200`、`?all=1`、`?format=json`） |
| `GET` | `/<repo_path>/actions/jobs/<job_id>/logs` | 拉取指定 GitHub Actions Job ID 日志 |
| `GET` | `/repos` | 只读仓库目录与别名列表（供前端看板自动拉取） |
| `GET` | `/health` | 健康检查、GitHub 凭据来源与 `content_store` 持久化状态 |

### 管理员端点（需 `Authorization: Bearer <GITGW_ADMIN_TOKEN>` 或 `X-Admin-Token`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/admin`、`/admin/` | 可视化管理控制台 HTML 外壳（`Accept: text/html`，零密钥内嵌） |
| `GET` / `PUT` | `/admin/prompt` | 读写全局默认引导说明（支持 `{{OWNER}}`、`{{REPO}}`、`{{GITHUB_URL}}`、`{{CLONE_PROXY_URL}}`、`{{TODO_URL}}`、`{{PATCH_URL}}`、`{{PRS_URL}}`） |
| `GET` / `PUT` / `DELETE` | `/admin/<repo_path>/prompt` | 读写或删除单仓库专属引导说明 |
| `GET` / `PUT` | `/admin/<repo_path>/todo` | 读写单仓库 TODO（支持 raw Markdown 或 JSON `{"content": "..."}`） |


## 贡献者 Key 鉴权（按 Key 绑定 `nickname`，支持 JSON / 文本热重载）

通过配置 `GITGW_PATCH_KEYS_FILE`（推荐，修改文件自动热重载无需重启）或 `GITGW_PATCH_KEYS` 环境变量，可限定仅持有效 Key 的贡献者调用 `POST /<repo_path>/patches`，并由服务端强制绑定 `nickname`（防止匿名刷 PR 与互相冒充）：

* **JSON 文件**（参考 [`patch-keys.json.example`](patch-keys.json.example)，支持对象或数组格式）：
  ```json
  {
    "alice": { "key": "sk_alice_xxx", "repos": ["Hana-ame/elyfn"] },
    "bob": "sk_bob_yyy"
  }
  ```
* **纯文本文件**（参考 [`patch-keys.txt.example`](patch-keys.txt.example)，每行 `<nickname>=<key> [repo1,repo2]`）：
  ```text
  alice=sk_alice_xxx Hana-ame/elyfn,Hana-ame/git-gateway
  bob=sk_bob_yyy
  ```
* **行内环境变量**：`GITGW_PATCH_KEYS="alice=sk_alice_xxx,bob=sk_bob_yyy"`。
* **共享匿名密钥（可选，默认关闭）**：设置 `GITGW_PATCH_API_KEY=<shared-key>` 即可开启最简共享模式（留空时不启用）；开启后 `/patches` 必须携带该 Key（`GITGW_ADMIN_TOKEN` 同时放行），调用方可自行指定 `nickname`，且可与独立 Key 文件并存。
* **强制闭环（Fail-Closed）**：设置 `GITGW_PATCH_AUTH_REQUIRED=true` 后，若未加载到任何 Key，`/patches` 直接返回 `503` 拒绝放行（未配置 Key 且未开启该开关时保持原有公开兼容行为）。
* **调用方式**：提交 Patch 时携带 `Authorization: Bearer <key>` 或 `X-Patch-Key: <key>`；省略 `nickname` 会自动使用 Key 绑定的昵称，传入不匹配的 `nickname` 返回 `403`，超出 Key 允许的 `repos` 范围同样返回 `403`。`/health` 的 `patch_auth` 字段会上报状态与 Key 数量（零密钥泄露）。

## 测试与验证

```bash
npm test               # 运行 node:test 端到端测试（tests/gateway.test.js）
npm run test:mutation  # 运行安全与配置不变量变异校验（scripts/security-mutations.mjs）
```

## Atlas Workshop 生态

本仓库可独立运行，也可通过 [**atlas-workshop**](https://github.com/Hana-ame/atlas-workshop) 与 [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas)、[**elyfn**](https://github.com/Hana-ame/elyfn)、[**pi-runner**](https://github.com/Hana-ame/pi-runner) 和 [**s3proxy**](https://github.com/Hana-ame/s3proxy) 一键集成部署。
