#!/usr/bin/env node
/**
 * 零常驻内存的轻量设备心跳与工作区目录上报脚本
 * - 执行一次即退出（适合 Windows 计划任务 / Linux systemd timer / Termux 手动或定时触发）
 * - 仅上报 OS、内存/磁盘概览与目录名称，绝不读取任何文件内容或凭据
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CFG_FILE = path.join(os.homedir(), ".config", "agent-cloud-memory", "config.json");

function loadConfig() {
	if (!fs.existsSync(CFG_FILE)) {
		throw new Error(`未找到配置文件：${CFG_FILE}`);
	}
	return JSON.parse(fs.readFileSync(CFG_FILE, "utf-8"));
}

function listSubdirs(rootDir) {
	if (!fs.existsSync(rootDir)) return [];
	try {
		return fs
			.readdirSync(rootDir, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.name.startsWith("."))
			.map((d) => d.name)
			.sort()
			.slice(0, 30);
	} catch {
		return [];
	}
}

async function main() {
	const cfg = loadConfig();
	const url = (process.env.ACM_URL || cfg.url || "").trim().replace(/\/+$/, "");
	if (!url) {
		throw new Error(`未配置服务地址，请在 ${CFG_FILE} 中填写 url 或设置 ACM_URL`);
	}
	const totalGb = (os.totalmem() / 1024 ** 3).toFixed(1);
	const freeGb = (os.freemem() / 1024 ** 3).toFixed(1);
	const uptimeH = (os.uptime() / 3600).toFixed(1);

	let specs = `${os.platform()}/${os.arch()} · RAM 可用 ${freeGb}/${totalGb} GiB · 运行 ${uptimeH}h`;
	if (Array.isArray(cfg.scan_roots) && cfg.scan_roots.length > 0) {
		const projects = [];
		for (const root of cfg.scan_roots) {
			const dirs = listSubdirs(root);
			if (dirs.length > 0) {
				projects.push(`${path.basename(root)}:[${dirs.slice(0, 12).join(",")}]`);
			}
		}
		if (projects.length > 0) {
			specs += ` · 目录 ${projects.join(" ; ")}`;
		}
	}

	const resp = await fetch(`${url}/api/v1/inventory/heartbeat`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${cfg.token}`,
			"Content-Type": "application/json",
			"X-Device-Id": cfg.device_id,
			"X-Agent-Id": cfg.agent_id || "heartbeat",
		},
		body: JSON.stringify({
			device_id: cfg.device_id,
			status: "online",
			specs_summary: specs.slice(0, 400),
		}),
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(`心跳上报失败 HTTP ${resp.status}: ${JSON.stringify(data)}`);
	}
	console.log(JSON.stringify({ ok: true, device_id: cfg.device_id, rev: data.rev, last_heartbeat_at: data.last_heartbeat_at }));
}

main().catch((err) => {
	console.error(err.message || err);
	process.exit(1);
});
