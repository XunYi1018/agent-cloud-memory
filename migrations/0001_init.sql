-- 全端多 Agent 共用云端记忆与能力中枢 — D1 初始化 Schema

PRAGMA foreign_keys = ON;

-- 1. 记忆主表（L0/L1/L2/L3 + 双时态 + 乐观锁 + 溯源）
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  legacy_path TEXT UNIQUE,
  idempotency_key TEXT UNIQUE,
  scope TEXT NOT NULL DEFAULT 'global',
  tier TEXT NOT NULL DEFAULT 'L1' CHECK (tier IN ('L0', 'L1', 'L2', 'L3')),
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  entities_json TEXT NOT NULL DEFAULT '[]',
  page_type TEXT NOT NULL DEFAULT 'fact',
  salience INTEGER NOT NULL DEFAULT 2 CHECK (salience BETWEEN 1 AND 3),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'candidate', 'superseded', 'archived', 'deleted')),
  confidence REAL NOT NULL DEFAULT 0.9,
  importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
  version INTEGER NOT NULL DEFAULT 1,
  global_rev INTEGER NOT NULL DEFAULT 0,
  source_device TEXT NOT NULL DEFAULT 'unknown',
  source_agent TEXT NOT NULL DEFAULT 'unknown',
  source_session TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  expires_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memories_scope_status ON memories(scope, status);
CREATE INDEX IF NOT EXISTS idx_memories_tier_status ON memories(tier, status);
CREATE INDEX IF NOT EXISTS idx_memories_global_rev ON memories(global_rev);
CREATE INDEX IF NOT EXISTS idx_memories_content_hash ON memories(content_hash);
CREATE INDEX IF NOT EXISTS idx_memories_expires_at ON memories(expires_at);
CREATE INDEX IF NOT EXISTS idx_memories_updated_at ON memories(updated_at DESC);

-- 2. 中英文双轨 FTS5 全文检索虚表（写入时由应用层填充 2-gram + 标识符分词文本）
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  memory_id UNINDEXED,
  title_tokens,
  summary_tokens,
  content_tokens,
  tags_tokens,
  tokenize = 'unicode61 remove_diacritics 0'
);

-- 3. 修订历史表（支持任意版本审计与一键回滚）
CREATE TABLE IF NOT EXISTS memory_revisions (
  revision_id TEXT PRIMARY KEY,
  memory_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  content TEXT NOT NULL,
  scope TEXT NOT NULL,
  tier TEXT NOT NULL,
  status TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  changed_by_device TEXT NOT NULL,
  changed_by_agent TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_revisions_memory ON memory_revisions(memory_id, version DESC);

-- 4. 轻量关系边表（替代/冲突/关联/派生）
CREATE TABLE IF NOT EXISTS memory_edges (
  id TEXT PRIMARY KEY,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  relation TEXT NOT NULL CHECK (relation IN ('supersedes', 'contradicts', 'relates_to', 'derived_from')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(from_id, to_id, relation),
  FOREIGN KEY (from_id) REFERENCES memories(id) ON DELETE CASCADE,
  FOREIGN KEY (to_id) REFERENCES memories(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_edges_from ON memory_edges(from_id);
CREATE INDEX IF NOT EXISTS idx_edges_to ON memory_edges(to_id);

-- 5. 记忆操作时间线（兼容旧 log.md 习惯并供审计查询）
CREATE TABLE IF NOT EXISTS memory_logs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  memory_id TEXT,
  source_device TEXT NOT NULL,
  source_agent TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_memory_logs_created ON memory_logs(created_at DESC);

-- 6. L0.5 全端设备节点注册表（电脑/VPS/手机/平板/云端）
CREATE TABLE IF NOT EXISTS inventory_nodes (
  device_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  device_type TEXT NOT NULL CHECK (device_type IN ('pc', 'vps', 'phone', 'tablet', 'cloud')),
  os TEXT NOT NULL DEFAULT '',
  tailscale_name TEXT NOT NULL DEFAULT '',
  specs_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'online' CHECK (status IN ('online', 'idle', 'offline')),
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  agents_json TEXT NOT NULL DEFAULT '[]',
  local_roots_json TEXT NOT NULL DEFAULT '[]',
  notes TEXT NOT NULL DEFAULT '',
  last_heartbeat_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 7. L0.5 个人资产与能力目录表（项目/MCP 端点/云服务/工具/硬件约束）
CREATE TABLE IF NOT EXISTS inventory_assets (
  asset_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('project', 'mcp_endpoint', 'service', 'skill', 'account_capability', 'storage', 'hardware')),
  name TEXT NOT NULL,
  owner_device_id TEXT NOT NULL DEFAULT 'cloud',
  location_ref TEXT NOT NULL DEFAULT '',
  what_it_can_do TEXT NOT NULL,
  constraints TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived', 'planned')),
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assets_device ON inventory_assets(owner_device_id, status);
CREATE INDEX IF NOT EXISTS idx_assets_kind ON inventory_assets(kind, status);

-- 8. 设备 × Agent 独立 Scoped Token 鉴权表（仅存 SHA-256 哈希，支持单端秒级吊销）
CREATE TABLE IF NOT EXISTS client_tokens (
  token_id TEXT PRIMARY KEY,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL,
  device_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'writer' CHECK (role IN ('admin', 'writer', 'readonly')),
  allowed_scopes_json TEXT NOT NULL DEFAULT '["*"]',
  can_write_global INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tokens_device ON client_tokens(device_id);

-- 9. OAuth 2.1 授权表（完全兼容 MCP OAuth 2.1 + PKCE + RFC 7591 动态注册）
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_secret_hash TEXT,
  client_name TEXT NOT NULL DEFAULT 'MCP Client',
  redirect_uris_json TEXT NOT NULL DEFAULT '[]',
  grant_types_json TEXT NOT NULL DEFAULT '["authorization_code","refresh_token"]',
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_pending_auth (
  req_id TEXT PRIMARY KEY,
  csrf_token TEXT NOT NULL,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  state TEXT,
  scope TEXT NOT NULL DEFAULT 'mcp:full',
  code_challenge TEXT NOT NULL,
  resource TEXT,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  device_id TEXT NOT NULL DEFAULT 'oauth',
  agent_id TEXT NOT NULL DEFAULT 'oauth-client',
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  token_type TEXT NOT NULL CHECK (token_type IN ('access', 'refresh')),
  client_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT,
  device_id TEXT NOT NULL DEFAULT 'oauth',
  agent_id TEXT NOT NULL DEFAULT 'oauth-client',
  role TEXT NOT NULL DEFAULT 'admin',
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
