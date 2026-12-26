/**
 * REST API v1（供 CLI、移动端非 MCP App、定时心跳脚本与 Web PWA 控制台统一调用）
 */

import type { Hono } from "hono";
import {
	listInventory,
	recordDeviceHeartbeat,
	removeAsset,
	upsertAsset,
	upsertDevice,
} from "../core/inventory-service.ts";
import {
	buildBootstrapContext,
	exportFullSnapshot,
	forgetMemory,
	getMemoriesByIds,
	handleHandoff,
	importBundle,
	recallMemories,
	rememberMemory,
	rollbackMemory,
	runScheduledConsolidation,
	updateMemory,
} from "../core/memory-service.ts";
import { createCloudflareVectorEngine } from "../search/hybrid.ts";
import {
	authenticateRequest,
	buildUnauthorizedResponse,
	createClientToken,
	listClientTokens,
	revokeClientToken,
} from "../security/auth.ts";
import type { AppEnv, AssetKind, AuthPrincipal, MemoryTier, TokenRole } from "../types.ts";

export function registerApiRoutes(app: Hono<{ Bindings: AppEnv; Variables: { principal: AuthPrincipal } }>): void {
	// 统一鉴权中间件覆盖 /api/v1/*
	app.use("/api/v1/*", async (c, next) => {
		const principal = await authenticateRequest(c.req.raw, c.env, c.executionCtx);
		if (!principal) {
			return buildUnauthorizedResponse(c.req.raw);
		}
		c.set("principal", principal);
		await next();
	});

	// 1. 当前身份与热启动
	app.get("/api/v1/whoami", (c) => c.json({ ok: true, principal: c.get("principal") }));

	app.get("/api/v1/bootstrap", async (c) => {
		const principal = c.get("principal");
		const res = await buildBootstrapContext(c.env, principal, {
			device_id: c.req.query("device_id") || undefined,
			project: c.req.query("project") || undefined,
			max_tokens: c.req.query("max_tokens") ? Number(c.req.query("max_tokens")) : undefined,
		});
		return c.json(res);
	});

	// 2. 检索记忆
	app.get("/api/v1/recall", async (c) => {
		const principal = c.get("principal");
		const scopesParam = c.req.query("scopes");
		const tiersParam = c.req.query("tiers");
		const tagsParam = c.req.query("tags");
		const res = await recallMemories(c.env, principal, {
			query: c.req.query("q") ?? c.req.query("query") ?? undefined,
			page: c.req.query("page") ?? undefined,
			scopes: scopesParam ? scopesParam.split(",").filter(Boolean) : undefined,
			tiers: tiersParam ? (tiersParam.split(",").filter(Boolean) as MemoryTier[]) : undefined,
			tags: tagsParam ? tagsParam.split(",").filter(Boolean) : undefined,
			top_k: c.req.query("top_k") ? Number(c.req.query("top_k")) : undefined,
			include_content: c.req.query("include_content") === "true",
			include_archived: c.req.query("include_archived") === "true",
		});
		return c.json(res);
	});

	app.post("/api/v1/recall", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Record<string, unknown>>().catch(() => ({}));
		const res = await recallMemories(c.env, principal, body as Parameters<typeof recallMemories>[2]);
		return c.json(res);
	});

	// 3. 记忆 CRUD + 版本历史 + 回滚
	app.get("/api/v1/memories", async (c) => {
		const principal = c.get("principal");
		const res = await recallMemories(c.env, principal, {
			scopes: c.req.query("scope") ? [c.req.query("scope")!] : undefined,
			tiers: c.req.query("tier") ? ([c.req.query("tier")!] as MemoryTier[]) : undefined,
			top_k: c.req.query("limit") ? Number(c.req.query("limit")) : 50,
			include_archived: c.req.query("include_archived") === "true",
		});
		return c.json(res);
	});

	app.post("/api/v1/memories", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Parameters<typeof rememberMemory>[2]>().catch(() => null);
		if (!body) return c.json({ ok: false, error: "无效 JSON" }, 400);
		const res = await rememberMemory(c.env, principal, body, c.executionCtx);
		return c.json(res, res.ok ? 200 : (res.statusCode as 400 | 403 | 409));
	});

	app.get("/api/v1/memories/:id", async (c) => {
		const principal = c.get("principal");
		const res = await getMemoriesByIds(c.env, principal, {
			ids: [c.req.param("id")],
			include_relations: true,
			include_revisions: c.req.query("revisions") !== "false",
		});
		if (res.memories.length === 0) return c.json({ ok: false, error: "未找到记忆" }, 404);
		return c.json({ ok: true, memory: res.memories[0] });
	});

	app.patch("/api/v1/memories/:id", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<{
			expected_version: number;
			patch: Parameters<typeof updateMemory>[2]["patch"];
			reason?: string;
		}>().catch(() => null);
		if (!body || typeof body.expected_version !== "number") {
			return c.json({ ok: false, error: "必须提供数字型 expected_version" }, 400);
		}
		const res = await updateMemory(
			c.env,
			principal,
			{ id: c.req.param("id"), expected_version: body.expected_version, patch: body.patch ?? {}, reason: body.reason },
			c.executionCtx,
		);
		return c.json(res, res.ok ? 200 : (res.statusCode as 400 | 403 | 404 | 409));
	});

	app.post("/api/v1/memories/:id/rollback", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<{ target_version: number; reason?: string }>().catch(() => null);
		if (!body || typeof body.target_version !== "number") {
			return c.json({ ok: false, error: "必须提供 target_version" }, 400);
		}
		const res = await rollbackMemory(
			c.env,
			principal,
			c.req.param("id"),
			body.target_version,
			body.reason,
			c.executionCtx,
		);
		return c.json(res, res.ok ? 200 : (res.statusCode as 400 | 403 | 404));
	});

	app.delete("/api/v1/memories/:id", async (c) => {
		const principal = c.get("principal");
		const mode = (c.req.query("mode") || "archive") as "archive" | "supersede" | "delete";
		const reason = c.req.query("reason") || "";
		const res = await forgetMemory(
			c.env,
			principal,
			{ id: c.req.param("id"), mode, reason },
			c.executionCtx,
		);
		return c.json(res, res.ok ? 200 : (res.statusCode as 400 | 403 | 404));
	});

	// 4. L0.5 全端设备与资产能力地图
	app.get("/api/v1/inventory", async (c) => {
		const res = await listInventory(c.env, {
			device_id: c.req.query("device_id") || undefined,
			kind: (c.req.query("kind") as AssetKind | undefined) || undefined,
			include_archived: c.req.query("include_archived") === "true",
		});
		return c.json({ ok: true, ...res });
	});

	app.put("/api/v1/inventory/devices/:deviceId", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Omit<Parameters<typeof upsertDevice>[2], "device_id">>().catch(() => null);
		if (!body) return c.json({ ok: false, error: "无效 JSON" }, 400);
		const res = await upsertDevice(c.env, principal, { ...body, device_id: c.req.param("deviceId") });
		return c.json(res, res.ok ? 200 : 400);
	});

	app.post("/api/v1/inventory/heartbeat", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Parameters<typeof recordDeviceHeartbeat>[2]>().catch(() => ({}));
		const res = await recordDeviceHeartbeat(c.env, principal, body);
		return c.json(res, res.ok ? 200 : 400);
	});

	app.put("/api/v1/inventory/assets/:assetId", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Omit<Parameters<typeof upsertAsset>[2], "asset_id">>().catch(() => null);
		if (!body) return c.json({ ok: false, error: "无效 JSON" }, 400);
		const res = await upsertAsset(c.env, principal, { ...body, asset_id: c.req.param("assetId") });
		return c.json(res, res.ok ? 200 : 400);
	});

	app.delete("/api/v1/inventory/assets/:assetId", async (c) => {
		const principal = c.get("principal");
		const res = await removeAsset(c.env, principal, c.req.param("assetId"), c.req.query("hard") === "true");
		return c.json(res, res.ok ? 200 : 403);
	});

	// 5. 跨端交接黑板 (Handoff)
	app.get("/api/v1/handoffs", async (c) => {
		const principal = c.get("principal");
		const taskId = c.req.query("task_id");
		const res = await handleHandoff(
			c.env,
			principal,
			taskId
				? { action: "read", task_id: taskId }
				: { action: "list_open", target_device: c.req.query("target_device") || undefined },
			c.executionCtx,
		);
		return c.json(res);
	});

	app.post("/api/v1/handoffs", async (c) => {
		const principal = c.get("principal");
		const body = await c.req.json<Parameters<typeof handleHandoff>[2]>().catch(() => null);
		if (!body) return c.json({ ok: false, error: "无效 JSON" }, 400);
		const res = await handleHandoff(c.env, principal, body, c.executionCtx);
		return c.json(res);
	});

	// 6. 实时增量同步与 WebSocket 订阅（直通 Durable Object MemoryHub）
	app.get("/api/v1/events/delta", async (c) => {
		const sinceRev = Number.parseInt(c.req.query("since_rev") ?? "0", 10) || 0;
		const limit = Number.parseInt(c.req.query("limit") ?? "100", 10) || 100;
		const hub = c.env.HUB.getByName("personal-hub");
		const data = await hub.getEventsSince(sinceRev, limit);
		return c.json({ ok: true, ...data });
	});

	app.get("/api/v1/events/ws", async (c) => {
		const hub = c.env.HUB.getByName("personal-hub");
		return hub.fetch(c.req.raw);
	});

	// 7. 设备 × Agent Token 管理（仅 admin）
	app.get("/api/v1/tokens", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可管理令牌" }, 403);
		const tokens = await listClientTokens(c.env.DB);
		return c.json({ ok: true, tokens });
	});

	app.post("/api/v1/tokens", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可签发令牌" }, 403);
		const body = await c.req
			.json<{
				label: string;
				device_id: string;
				agent_id: string;
				role?: TokenRole;
				allowed_scopes?: string[];
				can_write_global?: boolean;
			}>()
			.catch(() => null);
		if (!body || !body.label || !body.device_id || !body.agent_id) {
			return c.json({ ok: false, error: "label、device_id、agent_id 为必填项" }, 400);
		}
		const created = await createClientToken(c.env.DB, body);
		return c.json({ ok: true, token: created }, 201);
	});

	app.delete("/api/v1/tokens/:tokenId", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可吊销令牌" }, 403);
		const revoked = await revokeClientToken(c.env.DB, c.req.param("tokenId"));
		return c.json({ ok: true, revoked });
	});

	// 8. 导出 / 导入与手动整理
	app.get("/api/v1/export", async (c) => {
		const snapshot = await exportFullSnapshot(c.env);
		return c.json(snapshot);
	});

	app.post("/api/v1/import", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可执行批量导入" }, 403);
		const body = await c.req.json<Parameters<typeof importBundle>[2]>().catch(() => null);
		if (!body) return c.json({ ok: false, error: "无效 JSON" }, 400);
		const res = await importBundle(c.env, principal, body, c.executionCtx);
		return c.json(res);
	});

	app.post("/api/v1/admin/consolidate", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可手动触发整理备份" }, 403);
		const res = await runScheduledConsolidation(c.env);
		return c.json({ ok: true, ...res });
	});

	// 管理员：迁移后接续 global_rev 并分页重建 Vectorize bge-m3 向量索引
	app.post("/api/v1/admin/reindex", async (c) => {
		const principal = c.get("principal");
		if (principal.role !== "admin") return c.json({ ok: false, error: "仅管理员可执行向量重建" }, 403);
		const body = await c.req
			.json<{ offset?: number; limit?: number }>()
			.catch(() => ({} as { offset?: number; limit?: number }));
		const offset = Math.max(0, Math.floor(body?.offset ?? 0));
		const limit = Math.max(1, Math.min(40, Math.floor(body?.limit ?? 20)));

		const maxRevRow = await c.env.DB.prepare("SELECT COALESCE(MAX(global_rev), 0) AS max_rev FROM memories").first<{ max_rev: number }>();
		const hub = c.env.HUB.getByName("personal-hub");
		const seededRev = await hub.seedRev(maxRevRow?.max_rev ?? 0);

		const totalRow = await c.env.DB.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE status = 'active'").first<{ cnt: number }>();
		const total = totalRow?.cnt ?? 0;

		const rowsRes = await c.env.DB.prepare(
			`SELECT id, title, summary, content, scope, tier, status, tags_json
			 FROM memories WHERE status = 'active'
			 ORDER BY id ASC LIMIT ? OFFSET ?`,
		)
			.bind(limit, offset)
			.all<{
				id: string;
				title: string;
				summary: string;
				content: string;
				scope: string;
				tier: string;
				status: string;
				tags_json: string;
			}>();
		const rows = rowsRes.results ?? [];
		const vecEngine = createCloudflareVectorEngine(c.env);
		let embedded = 0;
		for (const row of rows) {
			let tagsText = "";
			try {
				const parsed = JSON.parse(row.tags_json);
				if (Array.isArray(parsed)) tagsText = parsed.join(" ");
			} catch {
				// ignore malformed tags
			}
			const embedText = `${row.title}\n${row.summary}\n${tagsText}\n${row.content}`.slice(0, 6000);
			const vec = await vecEngine.embed(embedText);
			if (vec) {
				await vecEngine.upsert(row.id, vec, {
					status: row.status,
					scope: row.scope,
					tier: row.tier,
				});
				embedded++;
			}
		}
		const nextOffset = offset + rows.length < total ? offset + rows.length : null;
		return c.json({
			ok: true,
			total,
			offset,
			processed: rows.length,
			embedded,
			next_offset: nextOffset,
			seeded_rev: seededRev,
		});
	});
}
