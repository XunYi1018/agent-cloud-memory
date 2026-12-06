#!/usr/bin/env node
/**
 * 通用存量 Markdown 记忆与 L0.5 资产种子导入脚本
 *
 * 用法：
 *   ACM_URL="https://mem.example.com" ACM_TOKEN="acm_xxx" \
 *     node scripts/import-markdown.mjs --dir ~/.memory --seed ./examples/inventory-seed.example.json --scope global
 *
 * 参数说明：
 *   --dir <path>    本地 Markdown 记忆根目录（支持递归扫描与 YAML Frontmatter）
 *   --seed <file>   可选，设备与资产种子 JSON 文件路径（格式见 examples/inventory-seed.example.json）
 *   --scope <str>   默认记忆作用域（默认 global，如 device:pc）
 *   --prefix <str>  page_path 路径前缀（可选）
 *   --batch <num>   每批导入条数（默认 8，避免 Workers AI 并发过高）
 */

import fs from "node:fs";
import path from "node:path";

const BASE_URL = (process.env.ACM_URL || "").trim().replace(/\/+$/, "");
const TOKEN = (process.env.ACM_TOKEN || "").trim();

if (!BASE_URL || !TOKEN) {
	console.error("错误：请通过环境变量 ACM_URL 和 ACM_TOKEN 提供服务地址与管理员令牌。");
	process.exit(1);
}

function parseArgs(argv) {
	const flags = {};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) continue;
		const eq = a.indexOf("=");
		if (eq !== -1) {
			flags[a.slice(2, eq)] = a.slice(eq + 1);
		} else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
			flags[a.slice(2)] = argv[++i];
		} else {
			flags[a.slice(2)] = true;
		}
	}
	return flags;
}

function parseFrontmatter(raw) {
	const text = raw.replace(/\r\n/g, "\n");
	const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
	if (!m) return { meta: {}, body: text.trim() };
	const meta = {};
	for (const line of m[1].split("\n")) {
		const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
		if (!kv) continue;
		const key = kv[1].trim();
		const val = kv[2].trim();
		if (val.startsWith("[") && val.endsWith("]")) {
			meta[key] = val
				.slice(1, -1)
				.split(",")
				.map((s) => s.trim().replace(/^["']|["']$/g, ""))
				.filter(Boolean);
		} else {
			meta[key] = val.replace(/^["']|["']$/g, "");
		}
	}
	return { meta, body: m[2].trim() };
}

function collectMarkdownMemories(rootDir, defaultScope, prefix) {
	const resolved = path.resolve(rootDir);
	if (!fs.existsSync(resolved)) {
		throw new Error(`未找到目录：${resolved}`);
	}
	const memories = [];
	const skipNames = new Set(["BOOTSTRAP.md", "MEMORY.md", "index.md", "log.md"]);

	function walk(dir) {
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "raw") continue;
				walk(full);
				continue;
			}
			if (!entry.name.endsWith(".md")) continue;
			const rel = path.relative(resolved, full).replace(/\\/g, "/");
			if (skipNames.has(rel)) continue;

			const raw = fs.readFileSync(full, "utf-8");
			const { meta, body } = parseFrontmatter(raw);
			if (!body) continue;

			const pagePath = prefix ? `${prefix.replace(/\/+$/, "")}/${rel}` : rel;
			const isArchived = rel.startsWith("archive/") || rel.includes("/archive/");
			const title = meta.title || path.basename(rel, ".md");
			const salience = Number(meta.salience) || 2;
			const tags = Array.isArray(meta.tags) ? meta.tags : ["imported"];

			let tier = meta.tier || "L1";
			let scope = meta.scope || defaultScope;
			if (!meta.tier) {
				if (rel.startsWith("user/") || rel.startsWith("identity/")) {
					tier = "L0";
					scope = "global";
				} else if (rel.startsWith("decisions/") || rel.startsWith("projects/")) {
					tier = "L2";
				}
			}

			memories.push({
				page_path: pagePath,
				title,
				summary: meta.summary || title,
				content: body,
				tier,
				scope,
				tags,
				page_type: meta.type || "fact",
				salience,
				importance: salience === 1 ? 5 : 3,
				status: isArchived ? "archived" : "active",
				idempotency_key: `import:${pagePath}`,
				kind: "migrate",
			});
		}
	}

	walk(resolved);
	return memories;
}

async function postImport(payload) {
	const resp = await fetch(`${BASE_URL}/api/v1/import`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${TOKEN}`,
			"Content-Type": "application/json",
			"X-Device-Id": process.env.ACM_DEVICE || "cli",
			"X-Agent-Id": "importer",
		},
		body: JSON.stringify(payload),
	});
	const data = await resp.json().catch(() => ({}));
	if (!resp.ok) {
		throw new Error(`HTTP ${resp.status}: ${JSON.stringify(data)}`);
	}
	return data;
}

async function main() {
	const flags = parseArgs(process.argv.slice(2));
	const batchSize = Math.max(1, Math.min(20, Number(flags.batch) || 8));

	if (!flags.dir && !flags.seed) {
		console.error("请至少指定 --dir <markdown目录> 或 --seed <资产JSON文件>");
		process.exit(1);
	}

	if (flags.seed) {
		const seedData = JSON.parse(fs.readFileSync(path.resolve(flags.seed), "utf-8"));
		const invRes = await postImport({
			devices: seedData.devices || [],
			assets: seedData.assets || [],
		});
		console.log("设备与资产导入完成：", JSON.stringify(invRes, null, 2));
	}

	if (flags.dir) {
		const memories = collectMarkdownMemories(flags.dir, flags.scope || "global", flags.prefix || "");
		console.log(`扫描到 ${memories.length} 篇 Markdown 记忆，按每批 ${batchSize} 条导入...`);
		let created = 0;
		let updated = 0;
		let skipped = 0;
		const errors = [];

		for (let i = 0; i < memories.length; i += batchSize) {
			const chunk = memories.slice(i, i + batchSize);
			try {
				const res = await postImport({ memories: chunk });
				created += res.memories_created || 0;
				updated += res.memories_updated || 0;
				skipped += res.memories_skipped || 0;
				if (res.errors?.length) errors.push(...res.errors);
				console.log(`批次 ${Math.floor(i / batchSize) + 1}: created=${res.memories_created || 0}, updated=${res.memories_updated || 0}, skipped=${res.memories_skipped || 0}`);
			} catch (err) {
				errors.push({ batch: i, error: String(err) });
				console.error(`批次 ${Math.floor(i / batchSize) + 1} 失败:`, err);
			}
		}

		console.log("\n=== 导入汇总 ===");
		console.log(JSON.stringify({ created, updated, skipped, errors }, null, 2));
		if (errors.length > 0) process.exitCode = 1;
	}
}

main().catch((err) => {
	console.error("导入失败:", err);
	process.exit(1);
});
