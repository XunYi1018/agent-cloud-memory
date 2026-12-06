/**
 * MCP OAuth 2.1 授权服务器（支持 PKCE S256、RFC 7591 动态客户端注册、Refresh Token 轮换与防爆破限流）
 * 动态适配当前请求 Host（支持多自定义域名与 workers.dev 无缝切换）。
 */

import type { Hono } from "hono";
import { ensureSchema } from "../core/schema.ts";
import {
	generateUlid,
	nowIso,
	randomToken,
	sha256Base64Url,
	sha256Hex,
	timingSafeEqualStr,
} from "../security/crypto.ts";
import type { AppEnv, AuthPrincipal } from "../types.ts";

const ACCESS_TOKEN_TTL_SEC = 30 * 24 * 3600; // 30 天
const REFRESH_TOKEN_TTL_SEC = 180 * 24 * 3600; // 180 天
const AUTH_CODE_TTL_SEC = 300; // 5 分钟
const PENDING_AUTH_TTL_SEC = 600; // 10 分钟

function escapeHtml(s: string): string {
	return s
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

function isSafeRedirectUri(raw: string): boolean {
	try {
		const u = new URL(raw);
		if (u.protocol === "https:" && Boolean(u.host)) return true;
		if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
			return true;
		}
		// 允许移动端自定义协议回调（如 cursor://、vscode:// 等非 javascript:/data:）
		if (/^[a-z][a-z0-9+.-]*:$/.test(u.protocol) && !["javascript:", "data:", "vbscript:"].includes(u.protocol)) {
			return true;
		}
		return false;
	} catch {
		return false;
	}
}

function getClientIp(request: Request): string {
	return (
		request.headers.get("cf-connecting-ip")?.trim() ||
		request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
		"unknown"
	);
}

function renderAuthorizeHtml(params: {
	origin: string;
	reqId: string;
	csrfToken: string;
	clientName: string;
	redirectUri: string;
	errorMsg?: string;
}): string {
	let redirectHost = params.redirectUri;
	try {
		const u = new URL(params.redirectUri);
		redirectHost = u.host || params.redirectUri;
	} catch {
		// keep raw
	}
	const errBlock = params.errorMsg
		? `<div class="err">${escapeHtml(params.errorMsg)}</div>`
		: "";

	return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>授权连接 · 云端共享记忆中枢</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: radial-gradient(circle at top, #17233a 0%, #090d16 70%);
      color: #e6edf3; padding: 20px; box-sizing: border-box;
    }
    .card {
      width: 100%; max-width: 440px; background: rgba(18, 24, 36, 0.94);
      border: 1px solid rgba(125, 160, 210, 0.22); border-radius: 16px;
      padding: 28px; box-shadow: 0 24px 60px rgba(0,0,0,0.5);
    }
    .badge {
      display: inline-block; font-size: 12px; padding: 4px 10px; border-radius: 999px;
      background: rgba(56, 139, 253, 0.16); color: #79c0ff; margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 20px; font-weight: 600; }
    p.sub { margin: 0 0 18px; font-size: 13px; color: #8b949e; line-height: 1.5; }
    .meta {
      background: rgba(10, 14, 22, 0.72); border: 1px solid rgba(139, 148, 158, 0.18);
      border-radius: 10px; padding: 12px 14px; font-size: 13px; margin-bottom: 18px; line-height: 1.7;
    }
    .meta b { color: #c9d1d9; }
    label { display: block; font-size: 13px; margin-bottom: 6px; color: #c9d1d9; }
    input[type=password], input[type=text] {
      width: 100%; box-sizing: border-box; padding: 11px 12px; border-radius: 10px;
      border: 1px solid rgba(139, 148, 158, 0.3); background: #0d1117; color: #e6edf3;
      font-size: 14px; margin-bottom: 14px; outline: none;
    }
    input:focus { border-color: #58a6ff; }
    button {
      width: 100%; padding: 12px; border-radius: 10px; border: 0; font-size: 14px;
      font-weight: 600; cursor: pointer; background: #238636; color: #fff;
    }
    button:hover { background: #2ea043; }
    .err {
      background: rgba(248, 81, 73, 0.14); border: 1px solid rgba(248, 81, 73, 0.45);
      color: #ffa198; padding: 10px 12px; border-radius: 10px; font-size: 13px; margin-bottom: 14px;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">OAuth 2.1 · PKCE · Cloud Memory</div>
    <h1>授权访问云端共享记忆中枢</h1>
    <p class="sub">输入管理员授权口令后，该 MCP 客户端将获得全端记忆与设备能力地图的读写权限。</p>
    <div class="meta">
      <div><b>服务端点：</b>${escapeHtml(params.origin)}/mcp</div>
      <div><b>请求客户端：</b>${escapeHtml(params.clientName)}</div>
      <div><b>回调地址：</b>${escapeHtml(redirectHost)}</div>
    </div>
    ${errBlock}
    <form method="POST" action="/authorize">
      <input type="hidden" name="req_id" value="${escapeHtml(params.reqId)}" />
      <input type="hidden" name="csrf_token" value="${escapeHtml(params.csrfToken)}" />
      <label for="device_label">设备/来源标记（可选，如 pc / mi / pad / claude）</label>
      <input id="device_label" name="device_label" type="text" placeholder="oauth" value="oauth" />
      <label for="password">管理员授权口令</label>
      <input id="password" name="password" type="password" required autofocus placeholder="请输入管理员口令" />
      <button type="submit">确认授权连接</button>
    </form>
  </div>
</body>
</html>`;
}

export function registerOAuthRoutes(app: Hono<{ Bindings: AppEnv; Variables: { principal: AuthPrincipal } }>): void {
	// 1. Protected Resource Metadata (RFC 9728)
	const protectedResourceHandler = (c: { req: { url: string }; json: (d: unknown) => Response }) => {
		const origin = new URL(c.req.url).origin;
		return c.json({
			resource: `${origin}/mcp`,
			authorization_servers: [origin],
			bearer_methods_supported: ["header"],
			scopes_supported: ["mcp:full", "mcp:read"],
		});
	};
	app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
	app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceHandler);

	// 2. Authorization Server Metadata (RFC 8414)
	app.get("/.well-known/oauth-authorization-server", (c) => {
		const origin = new URL(c.req.url).origin;
		return c.json({
			issuer: origin,
			authorization_endpoint: `${origin}/authorize`,
			token_endpoint: `${origin}/token`,
			registration_endpoint: `${origin}/register`,
			revocation_endpoint: `${origin}/revoke`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
			scopes_supported: ["mcp:full", "mcp:read"],
		});
	});

	// 3. Dynamic Client Registration (RFC 7591)
	app.post("/register", async (c) => {
		await ensureSchema(c.env.DB);
		const body = await c.req.json<Record<string, unknown>>().catch(() => null);
		if (!body) return c.json({ error: "invalid_client_metadata", error_description: "无效 JSON" }, 400);

		const redirectUrisRaw = Array.isArray(body.redirect_uris) ? body.redirect_uris.map(String) : [];
		if (redirectUrisRaw.length === 0 || !redirectUrisRaw.every(isSafeRedirectUri)) {
			return c.json(
				{ error: "invalid_redirect_uri", error_description: "至少提供一个合法的 redirect_uri" },
				400,
			);
		}
		const clientName = typeof body.client_name === "string" && body.client_name.trim()
			? body.client_name.trim().slice(0, 100)
			: "MCP Client";
		const authMethod =
			typeof body.token_endpoint_auth_method === "string" ? body.token_endpoint_auth_method : "none";
		const clientId = `acm_cli_${generateUlid().toLowerCase()}`;
		let clientSecret: string | undefined;
		let clientSecretHash: string | null = null;
		if (authMethod !== "none") {
			clientSecret = `acm_sec_${randomToken(24)}`;
			clientSecretHash = await sha256Hex(clientSecret);
		}

		await c.env.DB.prepare(
			`INSERT INTO oauth_clients
			 (client_id, client_secret_hash, client_name, redirect_uris_json, grant_types_json, token_endpoint_auth_method, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				clientId,
				clientSecretHash,
				clientName,
				JSON.stringify(redirectUrisRaw),
				JSON.stringify(["authorization_code", "refresh_token"]),
				authMethod,
				nowIso(),
			)
			.run();

		return c.json(
			{
				client_id: clientId,
				...(clientSecret ? { client_secret: clientSecret } : {}),
				client_name: clientName,
				redirect_uris: redirectUrisRaw,
				grant_types: ["authorization_code", "refresh_token"],
				response_types: ["code"],
				token_endpoint_auth_method: authMethod,
			},
			201,
		);
	});

	// 4. Authorization Endpoint (GET: 展示确认登录页)
	app.get("/authorize", async (c) => {
		await ensureSchema(c.env.DB);
		const url = new URL(c.req.url);
		const clientId = url.searchParams.get("client_id")?.trim() || "";
		const redirectUri = url.searchParams.get("redirect_uri")?.trim() || "";
		const responseType = url.searchParams.get("response_type")?.trim() || "";
		const codeChallenge = url.searchParams.get("code_challenge")?.trim() || "";
		const codeChallengeMethod = url.searchParams.get("code_challenge_method")?.trim() || "S256";
		const state = url.searchParams.get("state");
		const scope = url.searchParams.get("scope")?.trim() || "mcp:full";
		const resource = url.searchParams.get("resource")?.trim() || `${url.origin}/mcp`;

		if (responseType !== "code") {
			return c.text("unsupported_response_type: 仅支持 response_type=code", 400);
		}
		if (!codeChallenge || codeChallengeMethod !== "S256") {
			return c.text("invalid_request: 必须使用 PKCE S256", 400);
		}
		const client = await c.env.DB.prepare(
			"SELECT client_id, client_name, redirect_uris_json FROM oauth_clients WHERE client_id = ?",
		)
			.bind(clientId)
			.first<{ client_id: string; client_name: string; redirect_uris_json: string }>();
		if (!client) {
			return c.text("invalid_client: 未知 client_id，请先动态注册", 400);
		}
		const allowedUris: string[] = JSON.parse(client.redirect_uris_json);
		if (!allowedUris.includes(redirectUri)) {
			return c.text("invalid_redirect_uri: 回调地址未在客户端注册列表中", 400);
		}

		const reqId = randomToken(18);
		const csrfToken = randomToken(18);
		const expiresAt = Math.floor(Date.now() / 1000) + PENDING_AUTH_TTL_SEC;

		await c.env.DB.prepare(
			`INSERT INTO oauth_pending_auth
			 (req_id, csrf_token, client_id, client_name, redirect_uri, state, scope, code_challenge, resource, expires_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(reqId, csrfToken, clientId, client.client_name, redirectUri, state, scope, codeChallenge, resource, expiresAt)
			.run();

		return c.html(
			renderAuthorizeHtml({
				origin: url.origin,
				reqId,
				csrfToken,
				clientName: client.client_name,
				redirectUri,
			}),
		);
	});

	// 5. Authorization Endpoint (POST: 校验口令并签发 Authorization Code)
	app.post("/authorize", async (c) => {
		await ensureSchema(c.env.DB);
		const form = await c.req.parseBody();
		const reqId = String(form.req_id ?? "").trim();
		const csrfToken = String(form.csrf_token ?? "").trim();
		const password = String(form.password ?? "");
		const deviceLabel = String(form.device_label ?? "oauth").trim().slice(0, 32) || "oauth";
		const origin = new URL(c.req.url).origin;

		const pending = await c.env.DB.prepare("SELECT * FROM oauth_pending_auth WHERE req_id = ?")
			.bind(reqId)
			.first<{
				req_id: string;
				csrf_token: string;
				client_id: string;
				client_name: string;
				redirect_uri: string;
				state: string | null;
				scope: string;
				code_challenge: string;
				resource: string | null;
				expires_at: number;
			}>();

		const nowSec = Math.floor(Date.now() / 1000);
		if (!pending || pending.expires_at <= nowSec) {
			return c.text("授权会话已过期，请从客户端重新发起连接。", 400);
		}
		if (!(await timingSafeEqualStr(csrfToken, pending.csrf_token))) {
			return c.text("CSRF 校验失败。", 403);
		}

		const ip = getClientIp(c.req.raw);
		const hub = c.env.HUB.getByName("personal-hub");
		const rl = await hub.checkAuthRateLimit(ip);
		if (!rl.allowed) {
			return c.html(
				renderAuthorizeHtml({
					origin,
					reqId,
					csrfToken,
					clientName: pending.client_name,
					redirectUri: pending.redirect_uri,
					errorMsg: `失败次数过多，请 ${rl.retryAfterSec} 秒后重试。`,
				}),
				429,
			);
		}

		const ok = Boolean(c.env.ADMIN_PASSWORD) && (await timingSafeEqualStr(password, c.env.ADMIN_PASSWORD));
		await hub.recordAuthAttempt(ip, ok);
		if (!ok) {
			return c.html(
				renderAuthorizeHtml({
					origin,
					reqId,
					csrfToken,
					clientName: pending.client_name,
					redirectUri: pending.redirect_uri,
					errorMsg: "管理员口令不正确，请重试。",
				}),
				401,
			);
		}

		await c.env.DB.prepare("DELETE FROM oauth_pending_auth WHERE req_id = ?").bind(reqId).run();

		const rawCode = `acmc_${randomToken(28)}`;
		const codeHash = await sha256Hex(rawCode);
		await c.env.DB.prepare(
			`INSERT INTO oauth_codes
			 (code_hash, client_id, redirect_uri, code_challenge, scope, resource, device_id, agent_id, expires_at, used)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
		)
			.bind(
				codeHash,
				pending.client_id,
				pending.redirect_uri,
				pending.code_challenge,
				pending.scope,
				pending.resource,
				deviceLabel,
				pending.client_name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, 32) || "oauth-client",
				nowSec + AUTH_CODE_TTL_SEC,
			)
			.run();

		const target = new URL(pending.redirect_uri);
		target.searchParams.set("code", rawCode);
		if (pending.state) target.searchParams.set("state", pending.state);
		return c.redirect(target.toString(), 302);
	});

	// 6. Token Endpoint (authorization_code + refresh_token)
	app.post("/token", async (c) => {
		await ensureSchema(c.env.DB);
		const contentType = c.req.header("content-type") ?? "";
		let params: Record<string, string> = {};
		if (contentType.includes("application/json")) {
			const j = await c.req.json<Record<string, unknown>>().catch(() => ({}));
			for (const [k, v] of Object.entries(j)) params[k] = String(v ?? "");
		} else {
			const body = await c.req.parseBody();
			for (const [k, v] of Object.entries(body)) params[k] = String(v ?? "");
		}

		const grantType = params.grant_type ?? "";
		const nowSec = Math.floor(Date.now() / 1000);

		if (grantType === "authorization_code") {
			const code = params.code ?? "";
			const clientId = params.client_id ?? "";
			const redirectUri = params.redirect_uri ?? "";
			const codeVerifier = params.code_verifier ?? "";
			if (!code || !clientId || !codeVerifier) {
				return c.json({ error: "invalid_request", error_description: "缺少必需参数" }, 400);
			}

			const codeHash = await sha256Hex(code);
			const row = await c.env.DB.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?")
				.bind(codeHash)
				.first<{
					code_hash: string;
					client_id: string;
					redirect_uri: string;
					code_challenge: string;
					scope: string;
					resource: string | null;
					device_id: string;
					agent_id: string;
					expires_at: number;
					used: number;
				}>();

			if (!row || row.used === 1 || row.expires_at <= nowSec || row.client_id !== clientId) {
				return c.json({ error: "invalid_grant", error_description: "授权码无效或已过期" }, 400);
			}
			if (redirectUri && redirectUri !== row.redirect_uri) {
				return c.json({ error: "invalid_grant", error_description: "redirect_uri 不匹配" }, 400);
			}
			const computedChallenge = await sha256Base64Url(codeVerifier);
			if (!(await timingSafeEqualStr(computedChallenge, row.code_challenge))) {
				return c.json({ error: "invalid_grant", error_description: "PKCE code_verifier 校验失败" }, 400);
			}

			await c.env.DB.prepare("UPDATE oauth_codes SET used = 1 WHERE code_hash = ?").bind(codeHash).run();

			const issued = await issueOAuthTokenPair(c.env.DB, {
				clientId: row.client_id,
				scope: row.scope,
				resource: row.resource,
				deviceId: row.device_id,
				agentId: row.agent_id,
			});
			return c.json(issued);
		}

		if (grantType === "refresh_token") {
			const refreshToken = params.refresh_token ?? "";
			if (!refreshToken) {
				return c.json({ error: "invalid_request", error_description: "缺少 refresh_token" }, 400);
			}
			const hash = await sha256Hex(refreshToken);
			const row = await c.env.DB.prepare(
				"SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_type = 'refresh'",
			)
				.bind(hash)
				.first<{
					token_hash: string;
					client_id: string;
					scope: string;
					resource: string | null;
					device_id: string;
					agent_id: string;
					expires_at: number;
					revoked_at: number | null;
				}>();

			if (!row || row.revoked_at !== null || row.expires_at <= nowSec) {
				return c.json({ error: "invalid_grant", error_description: "refresh_token 无效或已吊销" }, 400);
			}
			if (params.client_id && params.client_id !== row.client_id) {
				return c.json({ error: "invalid_grant", error_description: "client_id 不匹配" }, 400);
			}

			// 轮换旧 refresh_token
			await c.env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?")
				.bind(nowSec, hash)
				.run();

			const issued = await issueOAuthTokenPair(c.env.DB, {
				clientId: row.client_id,
				scope: row.scope,
				resource: row.resource,
				deviceId: row.device_id,
				agentId: row.agent_id,
			});
			return c.json(issued);
		}

		return c.json({ error: "unsupported_grant_type" }, 400);
	});

	// 7. Token Revocation Endpoint (RFC 7009)
	app.post("/revoke", async (c) => {
		await ensureSchema(c.env.DB);
		const body = await c.req.parseBody().catch(() => ({} as Record<string, unknown>));
		const token = String((body as Record<string, unknown>).token ?? "").trim();
		if (token) {
			const hash = await sha256Hex(token);
			await c.env.DB.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?")
				.bind(Math.floor(Date.now() / 1000), hash)
				.run();
		}
		return c.body(null, 200);
	});
}

async function issueOAuthTokenPair(
	db: D1Database,
	meta: {
		clientId: string;
		scope: string;
		resource: string | null;
		deviceId: string;
		agentId: string;
	},
) {
	const nowSec = Math.floor(Date.now() / 1000);
	const accessToken = `acmo_at_${randomToken(32)}`;
	const refreshToken = `acmo_rt_${randomToken(32)}`;
	const [atHash, rtHash] = await Promise.all([sha256Hex(accessToken), sha256Hex(refreshToken)]);
	const role = meta.scope.includes("mcp:read") && !meta.scope.includes("mcp:full") ? "readonly" : "admin";

	await db.batch([
		db
			.prepare(
				`INSERT INTO oauth_tokens
				 (token_hash, token_type, client_id, scope, resource, device_id, agent_id, role, expires_at, created_at)
				 VALUES (?, 'access', ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(atHash, meta.clientId, meta.scope, meta.resource, meta.deviceId, meta.agentId, role, nowSec + ACCESS_TOKEN_TTL_SEC, nowSec),
		db
			.prepare(
				`INSERT INTO oauth_tokens
				 (token_hash, token_type, client_id, scope, resource, device_id, agent_id, role, expires_at, created_at)
				 VALUES (?, 'refresh', ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.bind(rtHash, meta.clientId, meta.scope, meta.resource, meta.deviceId, meta.agentId, role, nowSec + REFRESH_TOKEN_TTL_SEC, nowSec),
	]);

	return {
		access_token: accessToken,
		token_type: "Bearer",
		expires_in: ACCESS_TOKEN_TTL_SEC,
		refresh_token: refreshToken,
		scope: meta.scope,
	};
}
