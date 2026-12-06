# agent-cloud-memory

> **全端多 Agent 共用云端记忆与设备能力中枢** — 基于 Cloudflare Workers + Durable Objects (`MemoryHub`) + D1 (FTS5) + Vectorize (`bge-m3`) + R2 构建的个人 Serverless 记忆系统。

一套真正跑在边缘云上的个人 AI 长期记忆底座：**零自建服务器内存占用**，让你的桌面电脑（Windows / macOS / Linux）、云服务器（VPS）、手机（Android Termux）和平板上的所有 AI Agent（Antigravity、Claude、ChatGPT、Codex、DeepSeek CLI、OpenCode 等）实时读写同一份记忆、设备能力地图与跨端任务交接黑板。

---

## 核心架构

```mermaid
flowchart TB
    subgraph Clients["多端与多 Agent 接入层"]
        A1["Remote MCP 客户端<br/>(OAuth 2.1 + PKCE)"]
        A2["IDE / CLI Agent<br/>(Streamable HTTP / stdio-bridge)"]
        A3["零依赖终端 CLI (mem)<br/>Windows / Linux / Termux"]
        A4["移动端 / 桌面 PWA 控制台<br/>浏览器直接管理与签发令牌"]
    end

    subgraph CF["Cloudflare Workers (agent-cloud-memory)"]
        W["Hono 路由网关<br/>/mcp · /api/v1/* · /authorize · /"]
        DLP["安全防线<br/>DLP 密钥硬拦截 · 乐观锁 · Scoped Token"]
        HYB["混合检索引擎<br/>中英文双轨 FTS5 + bge-m3 向量 + RRF 融合"]
        DO["Durable Object: MemoryHub (SQLite)<br/>global_rev 增量同步 · 实时心跳 · 事件流"]
        CRON["每日 Cron 定时整理<br/>TTL 清理 · 离线巡检 · R2 全量冷备"]
    end

    subgraph Storage["无服务器存储层"]
        D1["Cloudflare D1 (SQLite + FTS5)<br/>记忆主表 · 修订历史 · 关系边 · 资产目录"]
        VEC["Cloudflare Vectorize (1024d cosine)<br/>@cf/baai/bge-m3 中英双语语义索引"]
        R2["Cloudflare R2<br/>每日全量 JSON 快照冷备"]
    end

    Clients --> W
    W --> DLP --> HYB
    W --> DO
    HYB --> D1
    HYB --> VEC
    CRON --> D1
    CRON --> R2
```

---

## 核心特性

- **分层记忆模型（L0 ~ L3 + L0.5 能力地图）**
  - **`L0` 核心画像**：用户长期偏好、身份与全局协作规范，新会话一键热启动注入。
  - **`L0.5` 设备与能力地图（Inventory）**：实时记录你的每一台设备（`pc` / `vps` / `phone` / `tablet` / `cloud`）在线心跳、硬件规格、本地目录、可用 MCP 端点与项目资产，让任意端上的 Agent 1 秒知道“你有什么设备、哪台能干什么”。
  - **`L1` 经验与 SOP**：排错踩坑记录、工具配置方法与高频操作手册。
  - **`L2` 项目与架构决策**：长期演进的项目上下文与技术选型决策。
  - **`L3` 跨端任务交接黑板（Handoff）**：强制 TTL 的跨设备/跨 Agent 派单接力（例如手机记录待办，回家后电脑上的 Agent 直接续做）。
- **两阶段省 Token 混合检索**：中英文双轨分词 FTS5（覆盖精确报错码、文件名、代码标识符）+ Workers AI `@cf/baai/bge-m3` 语义向量 + RRF 融合排序；先返回紧凑索引卡片，按需再调 `memory_get` 读全文。
- **双模认证与细粒度治理**：
  - 支持标准 **OAuth 2.1 + PKCE S256 + RFC 7591 动态客户端注册**（原生适配支持 Remote MCP 的客户端）。
  - 支持按 **「设备 × Agent」签发独立 Scoped Bearer Token**（`admin` / `writer` / `readonly`），任意设备丢失可秒级吊销对应令牌。
- **内置安全与数据可靠性**：
  - **DLP 密钥硬拦截**：写入前自动拦截 OpenAI / GitHub / AWS / PEM 私钥等真实凭据，杜绝密钥误入云端记忆。
  - **乐观锁 + 完整修订历史**：支持 `expected_version` 防并发覆盖与任意历史版本一键回滚。
  - **离线幂等写队列 + 每日 R2 全量冷备**：CLI 断网写入自动暂存本地队列，联网后 `mem flush` 幂等补发；云端每日自动备份全量快照到 R2。
- **零依赖跨端配套**：`cli/mem.mjs`、`cli/mcp-stdio-bridge.mjs`、`cli/sync-heartbeat.mjs` 全部仅用 Node.js 内置模块，Windows / macOS / Linux / Android Termux 复制即用。

---

## 8 个核心 MCP 工具

| 工具名 | 作用 |
| --- | --- |
| `memory_bootstrap` | 会话一键热启动（返回 L0 核心画像 + L0.5 全端设备与能力地图 + 活跃交接任务） |
| `memory_inventory` | 查询/更新设备节点、在线心跳与个人资产/能力清单（`list` / `upsert_device` / `upsert_asset` / `heartbeat` / `remove_asset`） |
| `memory_recall` | 中英文 FTS5 + `bge-m3` 向量 RRF 混合检索（支持无参索引路由与 `page` 路径直读） |
| `memory_get` | 批量读取记忆完整正文、关系边与历史修订版本 |
| `memory_remember` | 写入或更新记忆（内置 DLP 密钥硬拦截、幂等键与内容哈希去重） |
| `memory_update` | 带乐观锁（`expected_version`）更新记忆并留存修订快照 |
| `memory_forget` | 软归档（`archive`）、标记替代（`supersede`）或删除 |
| `memory_handoff` | 跨端 / 跨 Agent 共享工作交接黑板（`write` / `read` / `list_open` / `complete`） |

---

## 5 分钟快速开始

> 完整的每一步搭建命令、Cloudflare 资源初始化、多端 MCP/CLI/Termux/心跳定时任务接入、存量导入与无停机换域方案，请直接阅读 **[完整搭建与部署指南 (`docs/SETUP.md`)](docs/SETUP.md)**。

```bash
# 1. 克隆并安装依赖（需 Node.js >= 22）
git clone https://github.com/XunYi1018/agent-cloud-memory.git
cd agent-cloud-memory
npm install

# 2. 登录 Cloudflare CLI 并创建 D1 / Vectorize / R2 资源
npx cf auth login
npx cf d1 create agent-cloud-memory-db
npx cf vectorize create agent-cloud-memory-vec --dimensions=1024 --metric=cosine
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=status --type=string
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=scope --type=string
npx cf vectorize create-metadata-index agent-cloud-memory-vec --property-name=tier --type=string
npx cf r2 bucket create agent-cloud-memory-backups

# 3. 执行 D1 建表迁移（详见 docs/SETUP.md）并写入生产密钥
npx cf secret put ADMIN_PASSWORD
npx cf secret put BOOTSTRAP_ADMIN_TOKEN

# 4. 指定 D1 ID（及可选自定义域名）一键部署
ACM_D1_DATABASE_ID="<你的 D1 UUID>" ACM_DOMAIN="mem.example.com" npm run deploy
```

---

## 目录结构

```text
agent-cloud-memory/
├── cloudflare.config.ts          # Cloudflare Workers / D1 / Vectorize / R2 / DO / Cron 配置
├── migrations/
│   └── 0001_init.sql             # D1 完整建表 Schema（记忆表、FTS5 虚表、修订历史、关系边、资产表、OAuth/Token）
├── src/
│   ├── index.ts                  # Worker 入口（Hono 路由 + Scheduled Cron）
│   ├── hub.ts                    # Durable Object: MemoryHub（SQLite 实时版本与事件流）
│   ├── api/routes.ts             # REST API v1（记忆 CRUD、导入导出、Token 管理、资产/心跳/交接）
│   ├── core/                     # 记忆核心引擎、资产服务与自动 Schema 保障
│   ├── mcp/server.ts             # Streamable HTTP MCP (JSON-RPC 2.0) 8 大工具实现
│   ├── oauth/oauth21.ts          # OAuth 2.1 + PKCE S256 + RFC 7591 动态注册与防爆破授权页
│   ├── search/                   # 中英文双轨分词器 + FTS5/Vectorize RRF 混合检索
│   ├── security/                 # Scoped Bearer Token 鉴权、加密工具与 DLP 密钥硬拦截
│   └── ui/console.ts             # 零构建响应式 PWA 管理控制台
├── cli/
│   ├── mem.mjs                   # 跨端零依赖命令行工具（含断网离线写队列）
│   ├── mcp-stdio-bridge.mjs      # 零依赖 stdio <-> Streamable HTTP MCP 桥接器
│   └── sync-heartbeat.mjs        # 零常驻轻量设备心跳与工作区目录上报脚本
├── scripts/
│   └── import-markdown.mjs       # 通用本地 Markdown 记忆与资产种子批量导入脚本
├── skills/cloud-memory/SKILL.md  # 可直接装入各类 AI Agent 的使用技能规范
├── examples/                     # 客户端配置与 L0.5 资产种子示例模板
├── docs/SETUP.md                 # 从零搭建、部署与全端接入保姆级指南
└── test/                         # Cloudflare workerd 本地集成单元测试
```

---

## 开发与测试

```bash
npm run typecheck   # 生成 Cloudflare 绑定类型并执行严格类型检查
npm test            # 在本地 workerd 运行时跑全量单元测试（核心引擎 + MCP + OAuth 2.1 + DO）
npm run build       # 构建生产产物至 .cloudflare/output/
```

## License

[MIT](LICENSE)
