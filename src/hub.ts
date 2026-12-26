import { DurableObject } from "cloudflare:workers";
import type { AppEnv, DeviceStatus, HubEvent } from "./types.ts";

type PresenceRecord = {
	device_id: string;
	status: DeviceStatus;
	last_seen_at: string;
	agent_id: string;
	meta_json: string;
};

const MAX_RETAINED_EVENTS = 1000;
const AUTH_WINDOW_MS = 15 * 60 * 1000;
const AUTH_MAX_FAILURES = 5;

/**
 * 个人全端实时记忆中枢（SQLite-backed Durable Object）
 * - 维护全局单调递增版本号 global_rev（用于四端增量同步 delta sync）
 * - 维护四端实时在线心跳（Presence）
 * - 通过 WebSocket Hibernation API 实时推送变更事件给常驻端（PC / VPS / PWA）
 * - 为 OAuth 2.1 管理员授权页提供持久化防爆破限流
 */
export class MemoryHub extends DurableObject<AppEnv> {
	constructor(ctx: DurableObjectState, env: AppEnv) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS hub_meta (
					key TEXT PRIMARY KEY,
					value TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS hub_events (
					rev INTEGER PRIMARY KEY,
					event_type TEXT NOT NULL,
					scope TEXT NOT NULL,
					target_id TEXT NOT NULL,
					device_id TEXT NOT NULL,
					agent_id TEXT NOT NULL,
					summary TEXT NOT NULL,
					ts TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS hub_presence (
					device_id TEXT PRIMARY KEY,
					status TEXT NOT NULL,
					last_seen_at TEXT NOT NULL,
					agent_id TEXT NOT NULL,
					meta_json TEXT NOT NULL DEFAULT '{}'
				);
				CREATE TABLE IF NOT EXISTS hub_rate_limits (
					ip TEXT PRIMARY KEY,
					attempts INTEGER NOT NULL,
					window_start INTEGER NOT NULL
				);
				INSERT OR IGNORE INTO hub_meta (key, value) VALUES ('global_rev', '0');
			`);
		});
	}

	private readCurrentRev(): number {
		const row = this.ctx.storage.sql
			.exec<{ value: string }>("SELECT value FROM hub_meta WHERE key = 'global_rev'")
			.one();
		return Number.parseInt(row.value, 10) || 0;
	}

	/** 原子推进 global_rev、持久化事件并向所有已连接 WebSocket 广播 */
	async publishEvent(input: Omit<HubEvent, "rev" | "ts"> & { ts?: string }): Promise<HubEvent> {
		const nextRev = this.readCurrentRev() + 1;
		const ts = input.ts ?? new Date().toISOString();

		this.ctx.storage.sql.exec(
			"UPDATE hub_meta SET value = ? WHERE key = 'global_rev'",
			String(nextRev),
		);
		this.ctx.storage.sql.exec(
			`INSERT INTO hub_events (rev, event_type, scope, target_id, device_id, agent_id, summary, ts)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			nextRev,
			input.eventType,
			input.scope,
			input.targetId,
			input.deviceId,
			input.agentId,
			input.summary,
			ts,
		);
		if (nextRev > MAX_RETAINED_EVENTS) {
			this.ctx.storage.sql.exec(
				"DELETE FROM hub_events WHERE rev <= ?",
				nextRev - MAX_RETAINED_EVENTS,
			);
		}

		const event: HubEvent = {
			rev: nextRev,
			eventType: input.eventType,
			scope: input.scope,
			targetId: input.targetId,
			deviceId: input.deviceId,
			agentId: input.agentId,
			summary: input.summary,
			ts,
		};

		const payload = JSON.stringify({ type: "event", data: event });
		for (const ws of this.ctx.getWebSockets()) {
			try {
				ws.send(payload);
			} catch {
				// 忽略已断开的死连接，由平台回收
			}
		}

		return event;
	}

	async getCurrentRev(): Promise<number> {
		return this.readCurrentRev();
	}

	/** 跨库迁移接续版本号：仅在 minRev 大于当前值时单调推进 global_rev */
	async seedRev(minRev: number): Promise<number> {
		const current = this.readCurrentRev();
		const target = Math.max(0, Math.floor(minRev));
		if (target > current) {
			this.ctx.storage.sql.exec(
				"UPDATE hub_meta SET value = ? WHERE key = 'global_rev'",
				String(target),
			);
			return target;
		}
		return current;
	}

	async getEventsSince(
		sinceRev: number,
		limit = 100,
	): Promise<{ current_rev: number; events: HubEvent[] }> {
		const clamped = Math.max(1, Math.min(limit, 500));
		const rows = this.ctx.storage.sql
			.exec<{
				rev: number;
				event_type: HubEvent["eventType"];
				scope: string;
				target_id: string;
				device_id: string;
				agent_id: string;
				summary: string;
				ts: string;
			}>(
				`SELECT rev, event_type, scope, target_id, device_id, agent_id, summary, ts
				 FROM hub_events WHERE rev > ? ORDER BY rev ASC LIMIT ?`,
				sinceRev,
				clamped,
			)
			.toArray();

		return {
			current_rev: this.readCurrentRev(),
			events: rows.map((r) => ({
				rev: r.rev,
				eventType: r.event_type,
				scope: r.scope,
				targetId: r.target_id,
				deviceId: r.device_id,
				agentId: r.agent_id,
				summary: r.summary,
				ts: r.ts,
			})),
		};
	}

	async recordHeartbeat(
		deviceId: string,
		agentId: string,
		status: DeviceStatus = "online",
		specsSummary = "",
	): Promise<{ rev: number; last_seen_at: string }> {
		const now = new Date().toISOString();
		this.ctx.storage.sql.exec(
			`INSERT INTO hub_presence (device_id, status, last_seen_at, agent_id, meta_json)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET
			   status = excluded.status,
			   last_seen_at = excluded.last_seen_at,
			   agent_id = excluded.agent_id,
			   meta_json = excluded.meta_json`,
			deviceId,
			status,
			now,
			agentId,
			JSON.stringify({ specs_summary: specsSummary }),
		);

		const ev = await this.publishEvent({
			eventType: "inventory.device_updated",
			scope: `device:${deviceId}`,
			targetId: deviceId,
			deviceId,
			agentId,
			summary: `设备 ${deviceId} 心跳上报（${status}）`,
			ts: now,
		});
		return { rev: ev.rev, last_seen_at: now };
	}

	async listPresence(): Promise<
		Array<{
			device_id: string;
			status: DeviceStatus;
			last_seen_at: string;
			agent_id: string;
			meta_json: string;
		}>
	> {
		const rows = this.ctx.storage.sql
			.exec<PresenceRecord>(
				"SELECT device_id, status, last_seen_at, agent_id, meta_json FROM hub_presence ORDER BY device_id ASC",
			)
			.toArray();
		return rows.map((r) => ({
			device_id: r.device_id,
			status: r.status,
			last_seen_at: r.last_seen_at,
			agent_id: r.agent_id,
			meta_json: r.meta_json,
		}));
	}

	/** OAuth 管理员口令防爆破限流（单 IP 15 分钟内最多 5 次失败） */
	async checkAuthRateLimit(ip: string): Promise<{ allowed: boolean; retryAfterSec: number }> {
		const now = Date.now();
		const rows = this.ctx.storage.sql
			.exec<{ attempts: number; window_start: number }>(
				"SELECT attempts, window_start FROM hub_rate_limits WHERE ip = ?",
				ip,
			)
			.toArray();
		if (rows.length === 0) return { allowed: true, retryAfterSec: 0 };
		const row = rows[0]!;
		if (now - row.window_start > AUTH_WINDOW_MS) {
			this.ctx.storage.sql.exec("DELETE FROM hub_rate_limits WHERE ip = ?", ip);
			return { allowed: true, retryAfterSec: 0 };
		}
		if (row.attempts >= AUTH_MAX_FAILURES) {
			const retryAfterSec = Math.max(1, Math.ceil((AUTH_WINDOW_MS - (now - row.window_start)) / 1000));
			return { allowed: false, retryAfterSec };
		}
		return { allowed: true, retryAfterSec: 0 };
	}

	async recordAuthAttempt(ip: string, success: boolean): Promise<void> {
		if (success) {
			this.ctx.storage.sql.exec("DELETE FROM hub_rate_limits WHERE ip = ?", ip);
			return;
		}
		const now = Date.now();
		const rows = this.ctx.storage.sql
			.exec<{ attempts: number; window_start: number }>(
				"SELECT attempts, window_start FROM hub_rate_limits WHERE ip = ?",
				ip,
			)
			.toArray();
		if (rows.length === 0 || now - rows[0]!.window_start > AUTH_WINDOW_MS) {
			this.ctx.storage.sql.exec(
				`INSERT INTO hub_rate_limits (ip, attempts, window_start) VALUES (?, 1, ?)
				 ON CONFLICT(ip) DO UPDATE SET attempts = 1, window_start = excluded.window_start`,
				ip,
				now,
			);
		} else {
			this.ctx.storage.sql.exec(
				"UPDATE hub_rate_limits SET attempts = attempts + 1 WHERE ip = ?",
				ip,
			);
		}
	}

	/** 处理实时 WebSocket 订阅升级请求（Hibernation API） */
	async fetch(request: Request): Promise<Response> {
		if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
			return new Response("Expected WebSocket upgrade", { status: 426 });
		}
		const pair = new WebSocketPair();
		const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
		this.ctx.acceptWebSocket(server);
		server.send(
			JSON.stringify({
				type: "hello",
				current_rev: this.readCurrentRev(),
				ts: new Date().toISOString(),
			}),
		);
		return new Response(null, { status: 101, webSocket: client });
	}

	webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
		if (typeof message === "string" && message.trim() === "ping") {
			ws.send(JSON.stringify({ type: "pong", current_rev: this.readCurrentRev() }));
		}
	}

	webSocketClose(ws: WebSocket): void {
		try {
			ws.close();
		} catch {
			// ignore
		}
	}
}
