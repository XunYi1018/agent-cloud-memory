#!/usr/bin/env node
/**
 * 跨端零依赖云端记忆命令行工具（Windows / Linux / Android Termux 通用）
 * 配置文件：~/.config/agent-cloud-memory/config.json
 * 离线写队列：~/.config/agent-cloud-memory/offline-queue.jsonl
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CFG_DIR = path.join(os.homedir(), ".config", "agent-cloud-memory");
const CFG_FILE = path.join(CFG_DIR, "config.json");
const QUEUE_FILE = path.join(CFG_DIR, "offline-queue.jsonl");

function loadConfig() {
	let fileCfg = {};
	if (fs.existsSync(CFG_FILE)) {
		try {
			fileCfg = JSON.parse(fs.readFileSync(CFG_FILE, "utf-8"));
		} catch {
			fileCfg = {};
		}
	}
	return {
		url: (process.env.ACM_URL || fileCfg.url || "").trim().replace(/\/+$/, ""),
		token: process.env.ACM_TOKEN || fileCfg.token || "",
		device_id: process.env.ACM_DEVICE || fileCfg.device_id || os.hostname().toLowerCase(),
		agent_id: process.env.ACM_AGENT || fileCfg.agent_id || "cli",
	};
}

function parseFlags(argv) {
	const pos = [];
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a.startsWith("--")) {
			const eq = a.indexOf("=");
			if (eq !== -1) {
				flags[a.slice(2, eq)] = a.slice(eq + 1);
			} else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
				flags[a.slice(2)] = argv[++i];
			} else {
				flags[a.slice(2)] = true;
			}
		} else {
			pos.push(a);
		}
	}
	return { pos, flags };
}

async function apiReq(cfg, method, route, body) {
	if (!cfg.url) {
		throw new Error(`未配置服务地址，请写入 ${CFG_FILE} 的 url 字段或设置 ACM_URL`);
	}
	if (!cfg.token) {
		throw new Error(`未配置令牌，请写入 ${CFG_FILE} 或设置 ACM_TOKEN`);
	}
	const resp = await fetch(`${cfg.url}${route}`, {
		method,
		headers: {
			Authorization: `Bearer ${cfg.token}`,
			"Content-Type": "application/json",
			"X-Device-Id": cfg.device_id,
			"X-Agent-Id": cfg.agent_id,
		},
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(`HTTP ${resp.status}: ${data.error || data.message || JSON.stringify(data)}`);
	}
	return data;
}

function enqueueOffline(item) {
	fs.mkdirSync(CFG_DIR, { recursive: true });
	fs.appendFileSync(QUEUE_FILE, `${JSON.stringify(item)}\n`, "utf-8");
}

async function flushOfflineQueue(cfg) {
	if (!fs.existsSync(QUEUE_FILE)) return { flushed: 0, remaining: 0 };
	const lines = fs
		.readFileSync(QUEUE_FILE, "utf-8")
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	if (lines.length === 0) return { flushed: 0, remaining: 0 };

	const keep = [];
	let flushed = 0;
	for (const ln of lines) {
		try {
			const item = JSON.parse(ln);
			await apiReq(cfg, item.method, item.route, item.body);
			flushed++;
		} catch {
			keep.push(ln);
		}
	}
	if (keep.length === 0) fs.unlinkSync(QUEUE_FILE);
	else fs.writeFileSync(QUEUE_FILE, `${keep.join("\n")}\n`, "utf-8");
	return { flushed, remaining: keep.length };
}

function printHelp() {
	console.log(`mem — 全端多 Agent 云端共享记忆 CLI

用法：
  mem doctor                                      检查网络、延迟、鉴权与当前 global_rev
  mem bootstrap [--project <slug>]                一键热启动（L0 画像 + L0.5 四端设备与能力地图 + 交接）
  mem inventory [--device <id>] [--kind <kind>]   查看设备在线状态与个人资产能力清单
  mem recall [query] [--page <path>] [--scope s] [--full]
                                                  混合检索（无参返回索引；--page 按旧路径读取）
  mem get <id-or-path...>                         批量读取记忆全文与关系链
  mem remember --title <t> --content <c> [--summary s] [--scope global] [--tier L1] [--tags a,b]
                                                  写入记忆（断网自动入本地幂等队列）
  mem forget <id-or-path> [--mode archive|delete] [--reason r]
  mem handoff list|read|write|complete [flags]    读写跨端交接黑板
  mem heartbeat [--status online] [--specs "..."] 上报当前设备在线状态
  mem export [--out <file.json>]                  导出全量云端记忆与资产到本地 JSON
  mem flush                                       补发断网期间暂存的离线写入队列
  mem tokens list|mint|revoke ...                 管理员签发或秒级吊销设备令牌`);
}

async function main() {
	const [cmd, ...rest] = process.argv.slice(2);
	if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
		printHelp();
		return;
	}
	const cfg = loadConfig();
	const { pos, flags } = parseFlags(rest);

	if (cmd === "doctor") {
		const t0 = Date.now();
		const hResp = await fetch(`${cfg.url}/health`);
		const health = await hResp.json();
		const ms = Date.now() - t0;
		const who = await apiReq(cfg, "GET", "/api/v1/whoami");
		const fl = await flushOfflineQueue(cfg);
		console.log(JSON.stringify({ url: cfg.url, latency_ms: ms, health, principal: who.principal, offline_queue: fl }, null, 2));
		return;
	}

	if (cmd === "flush") {
		console.log(JSON.stringify(await flushOfflineQueue(cfg), null, 2));
		return;
	}

	if (cmd === "bootstrap") {
		const q = new URLSearchParams({ device_id: cfg.device_id });
		if (flags.project) q.set("project", String(flags.project));
		console.log(JSON.stringify(await apiReq(cfg, "GET", `/api/v1/bootstrap?${q}`), null, 2));
		return;
	}

	if (cmd === "inventory") {
		const q = new URLSearchParams();
		if (flags.device) q.set("device_id", String(flags.device));
		if (flags.kind) q.set("kind", String(flags.kind));
		if (flags.all) q.set("include_archived", "true");
		console.log(JSON.stringify(await apiReq(cfg, "GET", `/api/v1/inventory?${q}`), null, 2));
		return;
	}

	if (cmd === "recall") {
		const q = new URLSearchParams();
		const queryText = pos.join(" ").trim();
		if (queryText) q.set("q", queryText);
		if (flags.page) q.set("page", String(flags.page));
		if (flags.scope) q.set("scopes", String(flags.scope));
		if (flags.tier) q.set("tiers", String(flags.tier));
		if (flags.tags) q.set("tags", String(flags.tags));
		if (flags.top) q.set("top_k", String(flags.top));
		if (flags.full) q.set("include_content", "true");
		console.log(JSON.stringify(await apiReq(cfg, "GET", `/api/v1/recall?${q}`), null, 2));
		return;
	}

	if (cmd === "get") {
		if (pos.length === 0) throw new Error("请提供至少一个记忆 ID 或 legacy_path");
		const results = [];
		for (const id of pos) {
			results.push(await apiReq(cfg, "GET", `/api/v1/memories/${encodeURIComponent(id)}`));
		}
		console.log(JSON.stringify(results.length === 1 ? results[0] : results, null, 2));
		return;
	}

	if (cmd === "remember") {
		const body = {
			title: String(flags.title || pos[0] || "").trim(),
			content: String(flags.content || pos.slice(1).join(" ") || "").trim(),
			summary: flags.summary ? String(flags.summary) : undefined,
			scope: flags.scope ? String(flags.scope) : "global",
			tier: flags.tier ? String(flags.tier) : undefined,
			page_path: flags.page ? String(flags.page) : undefined,
			tags: flags.tags ? String(flags.tags).split(",").map((s) => s.trim()).filter(Boolean) : undefined,
			idempotency_key: flags.idem ? String(flags.idem) : `cli_${cfg.device_id}_${crypto.randomUUID()}`,
		};
		try {
			await flushOfflineQueue(cfg).catch(() => {});
			console.log(JSON.stringify(await apiReq(cfg, "POST", "/api/v1/memories", body), null, 2));
		} catch (err) {
			if (String(err).includes("fetch failed") || String(err).includes("ENOTFOUND") || String(err).includes("ETIMEDOUT")) {
				enqueueOffline({ method: "POST", route: "/api/v1/memories", body, queued_at: new Date().toISOString() });
				console.error(`网络暂不可达，已写入离线幂等队列（${QUEUE_FILE}），恢复联网后执行 mem flush 自动同步。`);
				return;
			}
			throw err;
		}
		return;
	}

	if (cmd === "forget") {
		const target = pos[0];
		if (!target) throw new Error("请提供记忆 ID 或 legacy_path");
		const q = new URLSearchParams({
			mode: String(flags.mode || "archive"),
			reason: String(flags.reason || "cli forget"),
		});
		console.log(JSON.stringify(await apiReq(cfg, "DELETE", `/api/v1/memories/${encodeURIComponent(target)}?${q}`), null, 2));
		return;
	}

	if (cmd === "handoff") {
		const action = pos[0] || "list";
		if (action === "list") {
			const q = flags.target ? `?target_device=${encodeURIComponent(String(flags.target))}` : "";
			console.log(JSON.stringify(await apiReq(cfg, "GET", `/api/v1/handoffs${q}`), null, 2));
			return;
		}
		if (action === "read") {
			const taskId = pos[1] || String(flags.task || "");
			console.log(JSON.stringify(await apiReq(cfg, "GET", `/api/v1/handoffs?task_id=${encodeURIComponent(taskId)}`), null, 2));
			return;
		}
		if (action === "complete") {
			const taskId = pos[1] || String(flags.task || "");
			console.log(JSON.stringify(await apiReq(cfg, "POST", "/api/v1/handoffs", { action: "complete", task_id: taskId }), null, 2));
			return;
		}
		if (action === "write") {
			const taskId = pos[1] || String(flags.task || "");
			console.log(
				JSON.stringify(
					await apiReq(cfg, "POST", "/api/v1/handoffs", {
						action: "write",
						task_id: taskId,
						target_device: flags.target ? String(flags.target) : undefined,
						next_owner: flags.owner ? String(flags.owner) : undefined,
						title: flags.title ? String(flags.title) : undefined,
						summary: flags.summary ? String(flags.summary) : undefined,
						content: flags.content ? String(flags.content) : undefined,
					}),
					null,
					2,
				),
			);
			return;
		}
		throw new Error(`未知 handoff 子命令：${action}`);
	}

	if (cmd === "heartbeat") {
		const body = {
			device_id: flags.device ? String(flags.device) : cfg.device_id,
			status: flags.status ? String(flags.status) : "online",
			specs_summary: flags.specs ? String(flags.specs) : undefined,
		};
		console.log(JSON.stringify(await apiReq(cfg, "POST", "/api/v1/inventory/heartbeat", body), null, 2));
		return;
	}

	if (cmd === "export") {
		const snap = await apiReq(cfg, "GET", "/api/v1/export");
		if (flags.out) {
			fs.writeFileSync(String(flags.out), JSON.stringify(snap, null, 2), "utf-8");
			console.log(`已导出 ${snap.memories.length} 条记忆、${snap.inventory.devices.length} 台设备至 ${flags.out}`);
		} else {
			console.log(JSON.stringify(snap, null, 2));
		}
		return;
	}

	if (cmd === "tokens") {
		const sub = pos[0] || "list";
		if (sub === "list") {
			console.log(JSON.stringify(await apiReq(cfg, "GET", "/api/v1/tokens"), null, 2));
			return;
		}
		if (sub === "mint") {
			const res = await apiReq(cfg, "POST", "/api/v1/tokens", {
				label: String(flags.label || `${flags.device}-${flags.agent}`),
				device_id: String(flags.device || ""),
				agent_id: String(flags.agent || ""),
				role: String(flags.role || "writer"),
			});
			console.log(JSON.stringify(res, null, 2));
			return;
		}
		if (sub === "revoke") {
			const id = pos[1];
			if (!id) throw new Error("请提供 token_id");
			console.log(JSON.stringify(await apiReq(cfg, "DELETE", `/api/v1/tokens/${encodeURIComponent(id)}`), null, 2));
			return;
		}
		throw new Error(`未知 tokens 子命令：${sub}`);
	}

	throw new Error(`未知命令：${cmd}，运行 mem --help 查看用法`);
}

main().catch((err) => {
	console.error("错误:", err.message || err);
	process.exit(1);
});
