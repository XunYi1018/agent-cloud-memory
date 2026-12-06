# 从零搭建与全端接入指南（SETUP）

本文档带你从零开始，在 Cloudflare 边缘云上完整搭建 `agent-cloud-memory`，并接入桌面电脑、VPS、手机/平板以及各类 AI Agent（Remote MCP / stdio MCP / CLI / PWA 控制台）。

---

## 一、前置要求

- **Node.js**：`>= 22.23`（推荐 Node 22 LTS 或 Node 24）
- **Cloudflare 账号**：开启 Workers、D1、Vectorize、Workers AI、Durable Objects、R2（个人轻度使用基本全部落在免费额度或极低成本区间）
- **域名（可选）**：若域名已托管在 Cloudflare DNS，可绑定自定义域名（如 `mem.example.com`）；若暂无域名，可直接使用 `*.workers.dev`

---

## 二、安装依赖并登录 Cloudflare

```bash
git clone https://github.com/XunYi1018/agent-cloud-memory.git
cd agent-cloud-memory
npm install

# 登录 Cloudflare CLI（浏览器授权）
npx cf auth login
```

---

## 三、创建云端存储资源

### 1. 创建 D1 数据库（建议选择离你最近的区域，如 `apac` / `wnam` / `weur`）

```bash
npx cf d1 create agent-cloud-memory-db --location apac
```

记录命令输出的 `database_id`（UUID 格式），后续配置需要用到。

### 2. 初始化 D1 数据库表结构

通过 `wrangler`（或 Cloudflare Dashboard D1 Console）将 `migrations/0001_init.sql` 应用到远端数据库：

```bash
npx wrangler d1 execute agent-cloud-memory-db --remote --file=./migrations/0001_init.sql
```

> 提示：服务端 `src/core/schema.ts` 也内置了幂等的 `ensureSchema()` 兜底初始化逻辑，即使跳过手动执行，首次请求时也会自动建表。

### 3. 创建 Vectorize 向量索引与元数据过滤索引

本项目默认使用 Workers AI 的 `@cf/baai/bge-m3`（中英双语效果极佳，输出维度为 `1024`，度量方式 `cosine`）：

```bash
npx cf vectorize create agent-cloud-memory-vec --dimensions=1024 --metric=cosine

# 为过滤字段建立元数据索引（用于按 status / scope / tier 精准过滤向量召回）
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=status --type=string
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=scope --type=string
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=tier --type=string
```

### 4. 创建 R2 备份存储桶

用于每日定时任务（UTC 19:00）自动归档全量 JSON 快照：

```bash
npx cf r2 bucket create agent-cloud-memory-backups
```

---

## 四、配置域名、绑定与生产密钥

### 1. 配置 `cloudflare.config.ts`

`cloudflare.config.ts` 支持直接读取环境变量，无需把你的真实 D1 ID 或域名提交到 Git：

- `ACM_D1_DATABASE_ID`：上一步创建的 D1 UUID（也可直接写入本地 `cloudflare.config.ts`，不要提交到公开仓库）
- `ACM_DOMAIN`：可选自定义域名，例如 `mem.example.com`；不传时默认开启 `workersDev: true`

> **未来换域名零停机迁移**：在 `cloudflare.config.ts` 的 `domains` 数组中同时追加新域名并部署，新旧域名自动共享同一套 D1 / Vectorize / Durable Object，各终端逐个替换地址后再移除旧域名即可。

### 2. 写入生产环境 Secrets

生成两段高强度随机密钥并写入 Cloudflare Workers Secrets：

```bash
# 1) OAuth 2.1 授权页管理员登录密码（用于浏览器授权 Remote MCP 客户端）
npx cf secret put ADMIN_PASSWORD

# 2) 初始管理员引导令牌（用于首次登录 PWA 控制台、签发设备令牌及导入数据）
#    建议用 node -e "console.log('acm_' + require('crypto').randomBytes(24).toString('hex'))" 生成
npx cf secret put BOOTSTRAP_ADMIN_TOKEN
```

本地开发调试时，可复制 `.dev.vars.example` 为 `.dev.vars` 并填入本地测试值，再运行 `npm run dev`。

---

## 五、部署与健康核验

### Windows (PowerShell)

```powershell
$env:ACM_D1_DATABASE_ID = "<你的 D1 UUID>"
$env:ACM_DOMAIN = "mem.example.com"   # 若不用自定义域名可省略此行
npm run deploy
```

### macOS / Linux

```bash
ACM_D1_DATABASE_ID="<你的 D1 UUID>" ACM_DOMAIN="mem.example.com" npm run deploy
```

### 验证部署成功

```bash
curl https://mem.example.com/health
```

返回类似以下 JSON 即表示 Worker 与 Durable Object (`MemoryHub`) 均已正常工作：

```json
{
  "ok": true,
  "service": "agent-cloud-memory",
  "version": "1.0.0",
  "host": "mem.example.com",
  "global_rev": 0,
  "ts": "2026-12-06T09:00:00.000Z"
}
```

随后在浏览器打开 `https://mem.example.com/`，输入你的 `BOOTSTRAP_ADMIN_TOKEN` 即可进入响应式 PWA 控制台（支持手机添加到主屏幕）。

---

## 六、按「设备 × Agent」签发独立令牌

强烈建议**不要把 `BOOTSTRAP_ADMIN_TOKEN` 直接分发到所有设备**，而是为每台设备/每个 Agent 签发独立的 Scoped Bearer Token：

1. 打开 `https://mem.example.com/` → 切换到 **令牌管理** 标签页；
2. 填写备注（如 `Laptop Antigravity`）、`device_id`（如 `pc`）、`agent_id`（如 `antigravity`）、角色（`writer` / `admin` / `readonly`），点击 **签发**；
3. 复制仅显示一次的 `acm_...` 令牌。

也可以在安装 CLI 后通过命令行管理：

```bash
mem tokens list
mem tokens mint --label "Android Termux" --device phone --agent cli --role writer
mem tokens revoke <token_id>   # 设备丢失时秒级吊销
```

---

## 七、多端与多 Agent 接入方式

### 方式 1：支持 Streamable HTTP + OAuth 2.1 的客户端（如 Claude / ChatGPT / Remote MCP）

直接在客户端添加 Remote MCP URL：

```text
https://mem.example.com/mcp
```

客户端会自动发现 `/.well-known/oauth-protected-resource/mcp`，弹出 OAuth 2.1 授权页，输入你设置的 `ADMIN_PASSWORD` 确认授权即可自动完成 PKCE 换取与刷新令牌轮换。

### 方式 2：支持自定义 Header 的 MCP 客户端（如 Antigravity / Cursor / Windsurf / OpenCode）

在客户端的 `mcp_config.json` 中配置 Streamable HTTP 端点与独立设备令牌：

```json
{
  "mcpServers": {
    "cloud-memory": {
      "serverUrl": "https://mem.example.com/mcp",
      "headers": {
        "Authorization": "Bearer acm_your_device_token",
        "X-Device-Id": "pc",
        "X-Agent-Id": "antigravity"
      }
    }
  }
}
```

### 方式 3：仅支持本地 `stdio` 的桌面/CLI 客户端（使用内置零依赖桥接器）

先准备本机配置文件 `~/.config/agent-cloud-memory/config.json`（参考 `examples/config.example.json`）：

```json
{
  "url": "https://mem.example.com",
  "token": "acm_your_device_token",
  "device_id": "pc",
  "agent_id": "stdio-bridge"
}
```

然后在客户端 MCP 配置中指向 `cli/mcp-stdio-bridge.mjs`：

```json
{
  "mcpServers": {
    "cloud-memory": {
      "command": "node",
      "args": ["/absolute/path/to/agent-cloud-memory/cli/mcp-stdio-bridge.mjs"]
    }
  }
}
```

> 桥接脚本为纯 Node 内置模块实现，**不依赖 `node_modules`**，可直接复制单文件到任意机器运行。

### 方式 4：跨端零依赖 CLI（`mem`）

将 `cli/mem.mjs` 复制到各端 PATH 路径即可（仅需 Node 22+，零外部依赖）：

- **Linux / VPS**：
  ```bash
  mkdir -p ~/.local/bin
  cp cli/mem.mjs ~/.local/bin/mem && chmod +x ~/.local/bin/mem
  ```
- **Android Termux**：
  ```bash
  mkdir -p ~/bin
  cp cli/mem.mjs ~/bin/mem && chmod +x ~/bin/mem
  ```
- **Windows**：将 `cli/mem.mjs` 放入固定目录，并在 PATH 中创建一个 `mem.cmd`：
  ```bat
  @echo off
  node "%USERPROFILE%\.local\bin\mem.mjs" %*
  ```

常用命令：

```bash
mem doctor                                           # 检查延迟、鉴权与同步断网队列
mem bootstrap                                        # 一键拉取 L0 画像 + L0.5 设备与资产地图
mem inventory                                        # 查看全部设备在线状态与可用工具
mem recall "Docker 网络排查"                          # 中英文混合检索
mem remember --title "部署规范" --content "..." --scope global --tier L1
mem handoff write task-01 --target pc --summary "回到电脑后处理打包发布"
mem export --out backup.json                         # 导出全量云端记忆与资产到本地 JSON
```

### 方式 5：轻量设备心跳上报（零常驻内存）

`cli/sync-heartbeat.mjs` 执行一次即退出，仅上报系统内存概览与 `scan_roots` 下的一级目录名称，绝不读取文件内容或凭据：

- **Linux systemd timer / cron**：每 30 分钟运行 `node /path/to/sync-heartbeat.mjs`
- **Windows 计划任务**：定时触发 `node.exe C:\path\to\sync-heartbeat.mjs`
- **Termux**：手动运行或接入 Termux:Tasker / cron

### 方式 6：给 AI Agent 装配 Skill 规范

将仓库内的 `skills/cloud-memory/SKILL.md` 复制到你的 Agent 技能目录（如 `~/.agents/skills/cloud-memory/SKILL.md` 或 `~/.gemini/config/skills/cloud-memory/SKILL.md`），让 Agent 自动遵循「会话先 `bootstrap` → 检索先 `recall` 后 `get` → 及时 `remember` → 严禁写入明文密钥」的最佳实践。

---

## 八、导入存量 Markdown 记忆与初始资产

如果你已有本地 `~/.memory` Markdown 笔记目录，可使用内置通用导入脚本幂等导入：

```bash
# 1. 复制并按需修改设备与资产种子模板
cp examples/inventory-seed.example.json my-seed.json

# 2. 一键导入资产清单与本地 Markdown 目录
ACM_URL="https://mem.example.com" \
ACM_TOKEN="acm_your_admin_token" \
node scripts/import-markdown.mjs \
  --seed ./my-seed.json \
  --dir ~/.memory \
  --scope global
```

---

## 九、数据备份与安全说明

1. **每日自动冷备**：Cron 触发器会在每日 UTC 19:00 自动把全量记忆、设备与资产导出为 JSON 快照存入 `agent-cloud-memory-backups` R2 桶。
2. **随时本地导出**：任意终端执行 `mem export --out memory-backup.json` 即可离线留档。
3. **DLP 密钥硬拦截**：服务端 `src/security/dlp.ts` 会在写入路径拦截常见 API Key、Token、PEM 私钥与凭据模式，防止敏感信息误存进云端记忆。
4. **本地测试**：在推送修改前可随时运行 `npm test`，在本地 `workerd` 仿真环境中完整验证核心引擎、混合检索、DLP、MCP、OAuth 2.1 和 Durable Object 同步。
