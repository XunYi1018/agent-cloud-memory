/**
 * 全端多 Agent 共用云端记忆与能力中枢 — 核心领域类型定义
 */

export type MemoryTier = "L0" | "L1" | "L2" | "L3";
export type MemoryStatus = "active" | "candidate" | "superseded" | "archived" | "deleted";
export type MemoryRelation = "supersedes" | "contradicts" | "relates_to" | "derived_from";
export type DeviceType = "pc" | "vps" | "phone" | "tablet" | "cloud";
export type DeviceStatus = "online" | "idle" | "offline";
export type AssetKind =
	| "project"
	| "mcp_endpoint"
	| "service"
	| "skill"
	| "account_capability"
	| "storage"
	| "hardware";
export type TokenRole = "admin" | "writer" | "readonly";

/** 运行时认证主体（来自 Scoped Bearer Token、Bootstrap Admin Token 或 OAuth 2.1） */
export interface AuthPrincipal {
	authType: "bootstrap_admin" | "scoped_token" | "oauth";
	tokenId: string;
	deviceId: string;
	agentId: string;
	role: TokenRole;
	allowedScopes: string[];
	canWriteGlobal: boolean;
}

export interface MemoryRecord {
	id: string;
	legacy_path: string | null;
	idempotency_key: string | null;
	scope: string;
	tier: MemoryTier;
	title: string;
	summary: string;
	content: string;
	content_hash: string;
	tags: string[];
	entities: string[];
	page_type: string;
	salience: number;
	status: MemoryStatus;
	confidence: number;
	importance: number;
	version: number;
	global_rev: number;
	source_device: string;
	source_agent: string;
	source_session: string | null;
	valid_from: string;
	valid_to: string | null;
	expires_at: string | null;
	access_count: number;
	last_accessed_at: string;
	created_at: string;
	updated_at: string;
}

export interface MemoryIndexCard {
	id: string;
	legacy_path: string | null;
	scope: string;
	tier: MemoryTier;
	title: string;
	summary: string;
	tags: string[];
	salience: number;
	status: MemoryStatus;
	confidence: number;
	importance: number;
	version: number;
	source_device: string;
	source_agent: string;
	updated_at: string;
	score?: number;
	content?: string;
}

export interface MemoryRevision {
	revision_id: string;
	memory_id: string;
	version: number;
	title: string;
	summary: string;
	content: string;
	scope: string;
	tier: MemoryTier;
	status: MemoryStatus;
	tags: string[];
	changed_by_device: string;
	changed_by_agent: string;
	reason: string;
	created_at: string;
}

export interface MemoryEdge {
	id: string;
	from_id: string;
	to_id: string;
	relation: MemoryRelation;
	note: string;
	created_at: string;
}

export interface InventoryNode {
	device_id: string;
	display_name: string;
	device_type: DeviceType;
	os: string;
	tailscale_name: string;
	specs_summary: string;
	status: DeviceStatus;
	capabilities: string[];
	agents: string[];
	local_roots: string[];
	notes: string;
	last_heartbeat_at: string;
	updated_at: string;
}

export interface InventoryAsset {
	asset_id: string;
	kind: AssetKind;
	name: string;
	owner_device_id: string;
	location_ref: string;
	what_it_can_do: string;
	constraints: string;
	tags: string[];
	status: "active" | "archived" | "planned";
	updated_at: string;
}

export interface HubEvent {
	rev: number;
	eventType:
		| "memory.created"
		| "memory.updated"
		| "memory.forgotten"
		| "inventory.device_updated"
		| "inventory.asset_updated"
		| "handoff.updated"
		| "maintenance.consolidated";
	scope: string;
	targetId: string;
	deviceId: string;
	agentId: string;
	summary: string;
	ts: string;
}

/** 可插拔向量检索引擎接口（支持真实 Workers AI + Vectorize 与本地测试降级） */
export interface VectorHit {
	id: string;
	score: number;
}

export interface VectorEngine {
	embed(text: string): Promise<number[] | null>;
	upsert(
		id: string,
		vector: number[],
		metadata: { scope: string; tier: string; status: string },
	): Promise<void>;
	query(
		vector: number[],
		opts: { topK: number; scope?: string; tier?: string; status?: string },
	): Promise<VectorHit[]>;
	deleteById(id: string): Promise<void>;
}

/** 兼容 Hono c.executionCtx 与 Cloudflare Workers ExecutionContext 的最小后台等待接口 */
export interface WaitUntilCtx {
	waitUntil(promise: Promise<unknown>): void;
}

/** Worker 运行时绑定接口（与 cloudflare.config.ts 保持一致） */
export interface AppEnv {
	DB: D1Database;
	VEC?: VectorizeIndex;
	BACKUPS?: R2Bucket;
	AI?: Ai;
	HUB: DurableObjectNamespace<import("./hub.ts").MemoryHub>;
	ADMIN_PASSWORD: string;
	BOOTSTRAP_ADMIN_TOKEN: string;
	APP_ENV?: string;
}
