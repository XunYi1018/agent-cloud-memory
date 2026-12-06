/**
 * 全端多 Agent 共用云端记忆与能力中枢 — Cloudflare Worker 主入口
 */

import { Hono } from "hono";
import { cors } from "hono/cors";
import { registerApiRoutes } from "./api/routes.ts";
import { runScheduledConsolidation } from "./core/memory-service.ts";
import { handleMcpHttpRequest } from "./mcp/server.ts";
import { registerOAuthRoutes } from "./oauth/oauth21.ts";
import { authenticateRequest, buildUnauthorizedResponse } from "./security/auth.ts";
import type { AppEnv, AuthPrincipal } from "./types.ts";
import { renderConsoleHtml, renderManifestJson } from "./ui/console.ts";

export { MemoryHub } from "./hub.ts";

const app = new Hono<{ Bindings: AppEnv; Variables: { principal: AuthPrincipal } }>();

app.use(
	"*",
	cors({
		origin: "*",
		allowHeaders: ["Authorization", "Content-Type", "Mcp-Session-Id", "X-Device-Id", "X-Agent-Id"],
		allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
		exposeHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
	}),
);

// 全局错误兜底（结构化 JSON 日志）
app.onError((err, c) => {
	console.error(JSON.stringify({ msg: "unhandled_error", path: c.req.path, error: String(err) }));
	return c.json({ ok: false, error: "internal_error", message: "服务端内部异常" }, 500);
});

// 健康检查（公开，不含任何隐私）
app.get("/health", async (c) => {
	const hub = c.env.HUB.getByName("personal-hub");
	const rev = await hub.getCurrentRev().catch(() => 0);
	return c.json({
		ok: true,
		service: "agent-cloud-memory",
		version: "1.0.0",
		host: new URL(c.req.url).host,
		global_rev: rev,
		ts: new Date().toISOString(),
	});
});

// 响应式 PWA 控制台与清单
app.get("/", (c) => c.html(renderConsoleHtml()));
app.get("/manifest.json", (c) =>
	c.body(renderManifestJson(), 200, { "Content-Type": "application/manifest+json; charset=utf-8" }),
);

// OAuth 2.1 授权端点（兼容 Claude / ChatGPT / Antigravity / 移动端 Remote MCP 客户端）
registerOAuthRoutes(app);

// Streamable HTTP MCP 端点（/mcp）
app.all("/mcp", async (c) => {
	const principal = await authenticateRequest(c.req.raw, c.env, c.executionCtx);
	if (!principal) {
		return buildUnauthorizedResponse(c.req.raw);
	}
	return handleMcpHttpRequest(c.req.raw, c.env, principal, c.executionCtx);
});

// REST API v1
registerApiRoutes(app);

export default {
	fetch(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> | Response {
		return app.fetch(request, env, ctx);
	},
	async scheduled(_controller: ScheduledController, env: AppEnv, ctx: ExecutionContext): Promise<void> {
		ctx.waitUntil(
			runScheduledConsolidation(env).then((res) => {
				console.log(JSON.stringify({ msg: "scheduled_consolidation_done", ...res }));
			}),
		);
	},
} satisfies ExportedHandler<AppEnv>;
