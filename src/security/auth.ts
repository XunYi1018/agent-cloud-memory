import { ensureSchema } from "../core/schema.ts";
import type { AppEnv, AuthPrincipal, TokenRole, WaitUntilCtx } from "../types.ts";
import { generateUlid, nowIso, randomToken, sha256Hex, timingSafeEqualStr } from "./crypto.ts";

interface ClientTokenRow {
	token_id: string;
	token_prefix: string;
	label: string;
	device_id: string;
	agent_id: string;
	role: TokenRole;
	allowed_scopes_json: string;
	can_write_global: number;
	last_used_at: string | null;
	revoked_at: string | null;
	created_at: string;
}

interface OAuthTokenRow {
	token_hash: string;
	client_id: string;
	scope: string;
	resource: string | null;
	device_id: string;
	agent_id: string;
	role: TokenRole;
	expires_at: number;
	revoked_at: number | null;
}

export function extractBearerToken(request: Request): string | null {
	const auth = request.headers.get("Authorization");
	if (auth && auth.toLowerCase().startsWith("bearer ")) {
		const token = auth.slice(7).trim();
		if (token) return token;
	}
	const url = new URL(request.url);
	const qp = url.searchParams.get("access_token");
	if (qp && qp.trim()) return qp.trim();
	return null;
}

/**
 * 统一鉴权入口：支持 Bootstrap Admin Token、设备×Agent 独立 Scoped Token、OAuth 2.1 Access Token
 */
export async function authenticateRequest(
	request: Request,
	env: AppEnv,
	ctx?: WaitUntilCtx,
): Promise<AuthPrincipal | null> {
	const rawToken = extractBearerToken(request);
	if (!rawToken) return null;

	await ensureSchema(env.DB);

	// 1. 检查 Bootstrap Admin Token（用于初始化签发各设备 Token 及紧急管理）
	if (env.BOOTSTRAP_ADMIN_TOKEN && (await timingSafeEqualStr(rawToken, env.BOOTSTRAP_ADMIN_TOKEN))) {
		const deviceId = request.headers.get("X-Device-Id")?.trim() || "pc";
		const agentId = request.headers.get("X-Agent-Id")?.trim() || "admin";
		return {
			authType: "bootstrap_admin",
			tokenId: "bootstrap-admin",
			deviceId,
			agentId,
			role: "admin",
			allowedScopes: ["*"],
			canWriteGlobal: true,
		};
	}

	const hash = await sha256Hex(rawToken);

	// 2. 检查设备 × Agent 独立 Scoped Token
	const tokenRow = await env.DB.prepare(
		`SELECT token_id, token_prefix, label, device_id, agent_id, role,
		        allowed_scopes_json, can_write_global, revoked_at
		 FROM client_tokens WHERE token_hash = ? LIMIT 1`,
	)
		.bind(hash)
		.first<ClientTokenRow>();

	if (tokenRow) {
		if (tokenRow.revoked_at) return null;
		const updateUsage = env.DB.prepare(
			"UPDATE client_tokens SET last_used_at = ? WHERE token_id = ?",
		)
			.bind(nowIso(), tokenRow.token_id)
			.run();
		if (ctx) {
			ctx.waitUntil(updateUsage);
		} else {
			await updateUsage;
		}
		let allowedScopes: string[] = ["*"];
		try {
			const parsed = JSON.parse(tokenRow.allowed_scopes_json);
			if (Array.isArray(parsed)) allowedScopes = parsed.map(String);
		} catch {
			allowedScopes = ["*"];
		}
		return {
			authType: "scoped_token",
			tokenId: tokenRow.token_id,
			deviceId: tokenRow.device_id,
			agentId: tokenRow.agent_id,
			role: tokenRow.role,
			allowedScopes,
			canWriteGlobal: tokenRow.can_write_global === 1,
		};
	}

	// 3. 检查 OAuth 2.1 Access Token
	const oauthRow = await env.DB.prepare(
		`SELECT token_hash, client_id, scope, resource, device_id, agent_id, role, expires_at, revoked_at
		 FROM oauth_tokens WHERE token_hash = ? AND token_type = 'access' LIMIT 1`,
	)
		.bind(hash)
		.first<OAuthTokenRow>();

	if (oauthRow) {
		const nowSec = Math.floor(Date.now() / 1000);
		if (oauthRow.revoked_at !== null || oauthRow.expires_at <= nowSec) {
			return null;
		}
		return {
			authType: "oauth",
			tokenId: `oauth:${oauthRow.client_id}`,
			deviceId: request.headers.get("X-Device-Id")?.trim() || oauthRow.device_id || "oauth",
			agentId: request.headers.get("X-Agent-Id")?.trim() || oauthRow.agent_id || "oauth-client",
			role: oauthRow.role,
			allowedScopes: ["*"],
			canWriteGlobal: oauthRow.role !== "readonly",
		};
	}

	return null;
}

export function matchesAllowedScope(allowedScopes: string[], scope: string): boolean {
	for (const pattern of allowedScopes) {
		if (pattern === "*" || pattern === scope) return true;
		if (pattern.endsWith("*")) {
			const prefix = pattern.slice(0, -1);
			if (scope.startsWith(prefix)) return true;
		}
	}
	return false;
}

export function canReadScope(principal: AuthPrincipal, scope: string): boolean {
	if (principal.role === "admin") return true;
	return matchesAllowedScope(principal.allowedScopes, scope);
}

export function canWriteScope(principal: AuthPrincipal, scope: string): boolean {
	if (principal.role === "readonly") return false;
	if (principal.role === "admin") return true;
	return matchesAllowedScope(principal.allowedScopes, scope);
}

export function buildUnauthorizedResponse(request: Request, message = "未授权：请提供有效的 Bearer Token 或完成 OAuth 2.1 授权"): Response {
	const origin = new URL(request.url).origin;
	const resourceMeta = `${origin}/.well-known/oauth-protected-resource/mcp`;
	return new Response(
		JSON.stringify({ error: "unauthorized", message }),
		{
			status: 401,
			headers: {
				"Content-Type": "application/json; charset=utf-8",
				"WWW-Authenticate": `Bearer resource_metadata="${resourceMeta}"`,
			},
		},
	);
}

export async function createClientToken(
	db: D1Database,
	input: {
		label: string;
		device_id: string;
		agent_id: string;
		role?: TokenRole;
		allowed_scopes?: string[];
		can_write_global?: boolean;
	},
): Promise<{
	token_id: string;
	token_prefix: string;
	raw_token: string;
	label: string;
	device_id: string;
	agent_id: string;
	role: TokenRole;
	allowed_scopes: string[];
	can_write_global: boolean;
	created_at: string;
}> {
	await ensureSchema(db);
	const tokenId = generateUlid();
	const slug = input.device_id.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "dev";
	const secretPart = randomToken(28);
	const rawToken = `acm_${slug}_${secretPart}`;
	const tokenPrefix = rawToken.slice(0, 14);
	const tokenHash = await sha256Hex(rawToken);
	const role: TokenRole = input.role ?? "writer";
	const allowedScopes = input.allowed_scopes?.length ? input.allowed_scopes : ["*"];
	// 默认允许各主力设备直接生效写入全局记忆（遵循用户确认的策略 2），同时允许为受限客户端关闭
	const canWriteGlobal = input.can_write_global ?? role !== "readonly";
	const createdAt = nowIso();

	await db
		.prepare(
			`INSERT INTO client_tokens
			 (token_id, token_prefix, token_hash, label, device_id, agent_id, role, allowed_scopes_json, can_write_global, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		.bind(
			tokenId,
			tokenPrefix,
			tokenHash,
			input.label.trim(),
			input.device_id.trim(),
			input.agent_id.trim(),
			role,
			JSON.stringify(allowedScopes),
			canWriteGlobal ? 1 : 0,
			createdAt,
		)
		.run();

	return {
		token_id: tokenId,
		token_prefix: tokenPrefix,
		raw_token: rawToken,
		label: input.label.trim(),
		device_id: input.device_id.trim(),
		agent_id: input.agent_id.trim(),
		role,
		allowed_scopes: allowedScopes,
		can_write_global: canWriteGlobal,
		created_at: createdAt,
	};
}

export async function listClientTokens(db: D1Database): Promise<
	Array<{
		token_id: string;
		token_prefix: string;
		label: string;
		device_id: string;
		agent_id: string;
		role: TokenRole;
		allowed_scopes: string[];
		can_write_global: boolean;
		last_used_at: string | null;
		revoked_at: string | null;
		created_at: string;
	}>
> {
	await ensureSchema(db);
	const res = await db
		.prepare(
			`SELECT token_id, token_prefix, label, device_id, agent_id, role,
			        allowed_scopes_json, can_write_global, last_used_at, revoked_at, created_at
			 FROM client_tokens ORDER BY created_at DESC`,
		)
		.all<ClientTokenRow>();

	return (res.results ?? []).map((r) => ({
		token_id: r.token_id,
		token_prefix: r.token_prefix,
		label: r.label,
		device_id: r.device_id,
		agent_id: r.agent_id,
		role: r.role,
		allowed_scopes: safeParseArray(r.allowed_scopes_json),
		can_write_global: r.can_write_global === 1,
		last_used_at: r.last_used_at,
		revoked_at: r.revoked_at,
		created_at: r.created_at,
	}));
}

export async function revokeClientToken(db: D1Database, tokenId: string): Promise<boolean> {
	await ensureSchema(db);
	const res = await db
		.prepare("UPDATE client_tokens SET revoked_at = ? WHERE token_id = ? AND revoked_at IS NULL")
		.bind(nowIso(), tokenId)
		.run();
	return (res.meta.changes ?? 0) > 0;
}

function safeParseArray(raw: string): string[] {
	try {
		const v = JSON.parse(raw);
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
}
