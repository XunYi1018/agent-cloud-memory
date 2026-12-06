/**
 * 中英文双轨分词器（面向 D1 SQLite FTS5）
 * - 英文 / 数字 / 代码标识符：保留原词，同时按驼峰、下划线、连字符、点号、斜杠拆分子词
 * - 中文连续片段（CJK）：输出连续 2-gram（单字保留原字），确保任意中文关键词可精准命中
 */

const CJK_RUN_RE = /[\u4e00-\u9fff\u3400-\u4dbf]+/g;
const IDENT_RUN_RE = /[A-Za-z0-9][A-Za-z0-9._:/@-]*/g;

function splitIdentifier(raw: string): string[] {
	const tokens = new Set<string>();
	const lower = raw.toLowerCase();
	if (lower.length >= 2) {
		tokens.add(lower);
	}
	// 按路径/符号切分
	const parts = raw.split(/[._:/@-]+/).filter(Boolean);
	for (const part of parts) {
		const pLower = part.toLowerCase();
		if (pLower.length >= 2 || /^\d+$/.test(pLower)) {
			tokens.add(pLower);
		}
		// 拆分 camelCase / PascalCase（如 PcMcpAgent -> pc, mcp, agent）
		const camelParts = part
			.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
			.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
			.toLowerCase()
			.split(/\s+/)
			.filter(Boolean);
		for (const cp of camelParts) {
			if (cp.length >= 2 || /^\d+$/.test(cp)) {
				tokens.add(cp);
			}
		}
	}
	return Array.from(tokens);
}

function splitCjkRun(run: string): string[] {
	const out: string[] = [];
	if (run.length === 1) {
		out.push(run);
		return out;
	}
	// 输出相邻 2-gram
	for (let i = 0; i < run.length - 1; i++) {
		out.push(run.slice(i, i + 2));
	}
	// 对短词（2-4字）也保留整词，增强短语精确匹配得分
	if (run.length >= 3 && run.length <= 4) {
		out.push(run);
	}
	return out;
}

/** 将任意文本转换为可存入 FTS5 虚表的空格分隔分词串 */
export function tokenizeForFts(text: string): string {
	if (!text) return "";
	const tokens: string[] = [];

	// 1. 提取中文片段
	for (const m of text.matchAll(CJK_RUN_RE)) {
		tokens.push(...splitCjkRun(m[0]));
	}

	// 2. 提取英文、数字与代码标识符
	for (const m of text.matchAll(IDENT_RUN_RE)) {
		tokens.push(...splitIdentifier(m[0]));
	}

	return tokens.join(" ");
}

/** 将用户查询转为安全的 FTS5 MATCH 表达式（自动转义特殊符号，零语法报错风险） */
export function buildFtsMatchQuery(query: string): string | null {
	const rawTokens = tokenizeForFts(query)
		.split(/\s+/)
		.map((t) => t.replace(/"/g, "").trim())
		.filter((t) => t.length > 0);

	if (rawTokens.length === 0) return null;

	// 去重并限制上限，避免超长查询拖垮 SQLite FTS5
	const unique = Array.from(new Set(rawTokens)).slice(0, 24);
	return unique.map((t) => `"${t}"`).join(" OR ");
}
