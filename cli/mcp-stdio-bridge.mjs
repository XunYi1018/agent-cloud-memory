#!/usr/bin/env node
/**
 * 极简零依赖 stdio <-> Remote Streamable HTTP MCP 桥接器
 * 适用于仅支持本地 stdio MCP（或不支持自定义 Authorization Header）的桌面/CLI 客户端。
 * 配置来源：环境变量 ACM_URL / ACM_TOKEN，或 ~/.config/agent-cloud-memory/config.json
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const CFG_FILE = path.join(os.homedir(), ".config", "agent-cloud-memory", "config.json");

function loadConfig() {
	let fileCfg = {};
	if (fs.existsSync(CFG_FILE)) {
		try {
			fileCfg = JSON.parse(fs.readFileSync(CFG_FILE, "utf-8"));
		} catch {
			fileCfg = {};
		}
	}
	const rawUrl = (process.env.ACM_URL || fileCfg.url || "").trim();
	if (!rawUrl) {
		throw new Error(`未配置云端记忆服务地址，请设置环境变量 ACM_URL 或在 ${CFG_FILE} 中填写 url`);
	}
	const baseUrl = rawUrl.replace(/\/+$/, "");
	return {
		mcpUrl: baseUrl.endsWith("/mcp") ? baseUrl : `${baseUrl}/mcp`,
		token: process.env.ACM_TOKEN || fileCfg.token || "",
		deviceId: process.env.ACM_DEVICE || fileCfg.device_id || "pc",
		agentId: process.env.ACM_AGENT || fileCfg.agent_id || "stdio-bridge",
	};
}

const cfg = loadConfig();
let sessionId = "";
let chain = Promise.resolve();

async function postWithRetry(url, headers, body, maxAttempts = 3) {
	let lastErr;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		try {
			const reqHeaders = {
				...headers,
				"User-Agent": "agent-cloud-memory-bridge/1.0",
			};
			if (attempt > 1) {
				reqHeaders.Connection = "close";
			}
			return await fetch(url, {
				method: "POST",
				headers: reqHeaders,
				body,
				signal: AbortSignal.timeout(25_000),
			});
		} catch (err) {
			lastErr = err;
			if (attempt < maxAttempts) {
				await new Promise((r) => setTimeout(r, 250 * attempt));
			}
		}
	}
	throw lastErr;
}

async function forwardLine(trimmed) {
	let parsed;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return;
	}

	try {
		const headers = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${cfg.token}`,
			"X-Device-Id": cfg.deviceId,
			"X-Agent-Id": cfg.agentId,
		};
		if (sessionId) headers["Mcp-Session-Id"] = sessionId;

		const resp = await postWithRetry(cfg.mcpUrl, headers, trimmed);
		const nextSid = resp.headers.get("mcp-session-id");
		if (nextSid) sessionId = nextSid;

		if (resp.status === 202 || resp.status === 204) return;
		const contentType = (resp.headers.get("content-type") || "").toLowerCase();
		const text = await resp.text();
		if (contentType.includes("text/event-stream")) {
			for (const line of text.split(/\r?\n/)) {
				if (line.startsWith("data:")) {
					const payload = line.slice(5).trim();
					if (payload && payload !== "[DONE]") {
						process.stdout.write(`${payload}\n`);
					}
				}
			}
		} else if (text.trim()) {
			process.stdout.write(`${text.trim()}\n`);
		}
	} catch (err) {
		if (parsed && parsed.id !== undefined) {
			const causeDetail = err?.cause?.code || err?.cause?.message || "";
			const detail = causeDetail ? `${err.message || err} (${causeDetail})` : `${err.message || err}`;
			process.stdout.write(
				`${JSON.stringify({
					jsonrpc: "2.0",
					id: parsed.id,
					error: { code: -32000, message: `Cloud Memory Bridge Error: ${detail}` },
				})}\n`,
			);
		}
	}
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	chain = chain.then(() => forwardLine(trimmed));
});

rl.on("close", () => {
	chain.finally(() => process.exit(0));
});
