import type { AppEnv, MemoryIndexCard, MemoryTier, VectorEngine, VectorHit } from "../types.ts";
import { buildFtsMatchQuery } from "./tokenizer.ts";

const EMBEDDING_MODEL = "@cf/baai/bge-m3";

/** Cloudflare Workers AI (bge-m3) + Vectorize 适配器（测试环境或无远程绑定时平滑降级） */
export function createCloudflareVectorEngine(env: AppEnv): VectorEngine {
	const disabled = env.APP_ENV === "test" || !env.AI || !env.VEC;

	return {
		async embed(text: string): Promise<number[] | null> {
			if (disabled || !env.AI) return null;
			const clipped = text.trim().slice(0, 6000);
			if (!clipped) return null;
			try {
				const out = (await env.AI.run(EMBEDDING_MODEL as keyof AiModels, {
					text: [clipped],
				} as never)) as { data?: number[][] };
				const vec = out?.data?.[0];
				return Array.isArray(vec) && vec.length > 0 ? vec : null;
			} catch (err) {
				console.warn(JSON.stringify({ msg: "embedding_fallback", error: String(err) }));
				return null;
			}
		},

		async upsert(id, vector, metadata) {
			if (disabled || !env.VEC) return;
			try {
				await env.VEC.upsert([
					{
						id,
						values: vector,
						metadata,
					},
				]);
			} catch (err) {
				console.warn(JSON.stringify({ msg: "vector_upsert_failed", id, error: String(err) }));
			}
		},

		async query(vector, opts): Promise<VectorHit[]> {
			if (disabled || !env.VEC) return [];
			try {
				const filter: Record<string, string> = {};
				if (opts.status) filter.status = opts.status;
				if (opts.scope) filter.scope = opts.scope;
				if (opts.tier) filter.tier = opts.tier;

				const res = await env.VEC.query(vector, {
					topK: Math.min(20, Math.max(5, opts.topK)),
					returnMetadata: "none",
					...(Object.keys(filter).length > 0 ? { filter } : {}),
				});
				return (res.matches ?? []).map((m) => ({ id: m.id, score: m.score }));
			} catch (err) {
				console.warn(JSON.stringify({ msg: "vector_query_failed", error: String(err) }));
				return [];
			}
		},

		async deleteById(id: string) {
			if (disabled || !env.VEC) return;
			try {
				await env.VEC.deleteByIds([id]);
			} catch (err) {
				console.warn(JSON.stringify({ msg: "vector_delete_failed", id, error: String(err) }));
			}
		},
	};
}

interface RawMemoryRow {
	id: string;
	legacy_path: string | null;
	scope: string;
	tier: MemoryTier;
	title: string;
	summary: string;
	content: string;
	tags_json: string;
	salience: number;
	status: MemoryIndexCard["status"];
	confidence: number;
	importance: number;
	version: number;
	source_device: string;
	source_agent: string;
	access_count: number;
	updated_at: string;
}

export interface HybridSearchOptions {
	query: string;
	scopes?: string[];
	tiers?: MemoryTier[];
	tags?: string[];
	includeArchived?: boolean;
	topK?: number;
	includeContent?: boolean;
	vectorEngine: VectorEngine;
}

/**
 * 混合检索引擎：FTS5 BM25 + Vectorize 语义向量 + RRF 融合 + 时间衰减 + 重要度与命中加权
 */
export async function hybridSearchMemories(
	db: D1Database,
	opts: HybridSearchOptions,
): Promise<MemoryIndexCard[]> {
	const topK = Math.max(1, Math.min(opts.topK ?? 8, 30));
	const candidatePool = Math.max(topK * 3, 24);
	const ftsQuery = buildFtsMatchQuery(opts.query);

	// 1. 并行执行 FTS5 精确/分词检索 与 Vectorize 语义检索
	const ftsPromise = (async (): Promise<Array<{ id: string; rank: number }>> => {
		if (!ftsQuery) return [];
		const conditions: string[] = ["memories_fts MATCH ?"];
		const params: unknown[] = [ftsQuery];

		if (opts.includeArchived) {
			conditions.push("m.status IN ('active', 'archived', 'candidate')");
		} else {
			conditions.push("m.status = 'active'");
		}
		if (opts.scopes && opts.scopes.length > 0) {
			conditions.push(`m.scope IN (${opts.scopes.map(() => "?").join(",")})`);
			params.push(...opts.scopes);
		}
		if (opts.tiers && opts.tiers.length > 0) {
			conditions.push(`m.tier IN (${opts.tiers.map(() => "?").join(",")})`);
			params.push(...opts.tiers);
		}

		const sql = `
			SELECT m.id, bm25(memories_fts, 4.0, 2.5, 1.0, 3.0) AS rank_score
			FROM memories_fts
			JOIN memories m ON m.id = memories_fts.memory_id
			WHERE ${conditions.join(" AND ")}
			ORDER BY rank_score ASC
			LIMIT ?
		`;
		params.push(candidatePool);
		try {
			const res = await db.prepare(sql).bind(...params).all<{ id: string; rank_score: number }>();
			return (res.results ?? []).map((r, i) => ({ id: r.id, rank: i + 1 }));
		} catch (err) {
			console.warn(JSON.stringify({ msg: "fts_query_error", error: String(err) }));
			return [];
		}
	})();

	const vecPromise = (async (): Promise<Array<{ id: string; rank: number; sim: number }>> => {
		const vec = await opts.vectorEngine.embed(opts.query);
		if (!vec) return [];
		const hits = await opts.vectorEngine.query(vec, {
			topK: candidatePool,
			status: opts.includeArchived ? undefined : "active",
			scope: opts.scopes?.length === 1 ? opts.scopes[0] : undefined,
			tier: opts.tiers?.length === 1 ? opts.tiers[0] : undefined,
		});
		return hits.map((h, i) => ({ id: h.id, rank: i + 1, sim: h.score }));
	})();

	// 2. 精准 LIKE 兜底（处理精确标识符、报错码、文件名、极短路径等）
	const likePromise = (async (): Promise<Array<{ id: string; rank: number }>> => {
		const q = opts.query.trim();
		if (q.length < 2 || q.length > 80) return [];
		const likePattern = `%${q}%`;
		const statusClause = opts.includeArchived
			? "status IN ('active', 'archived', 'candidate')"
			: "status = 'active'";
		try {
			const res = await db
				.prepare(
					`SELECT id FROM memories
					 WHERE ${statusClause}
					   AND (title LIKE ? OR summary LIKE ? OR legacy_path LIKE ? OR tags_json LIKE ? OR content LIKE ?)
					 ORDER BY salience ASC, updated_at DESC
					 LIMIT 12`,
				)
				.bind(likePattern, likePattern, likePattern, likePattern, likePattern)
				.all<{ id: string }>();
			return (res.results ?? []).map((r, i) => ({ id: r.id, rank: i + 1 }));
		} catch (err) {
			console.warn(JSON.stringify({ msg: "like_query_error", error: String(err) }));
			return [];
		}
	})();

	const [ftsHits, vecHits, likeHits] = await Promise.all([ftsPromise, vecPromise, likePromise]);

	// 3. Reciprocal Rank Fusion (RRF, k = 60)
	const RRF_K = 60;
	const rrfScores = new Map<string, number>();

	for (const hit of ftsHits) {
		rrfScores.set(hit.id, (rrfScores.get(hit.id) ?? 0) + 1.25 / (RRF_K + hit.rank));
	}
	for (const hit of vecHits) {
		// 仅保留合理语义相似度的向量命中
		if (hit.sim >= 0.28) {
			rrfScores.set(hit.id, (rrfScores.get(hit.id) ?? 0) + (1.1 + hit.sim * 0.4) / (RRF_K + hit.rank));
		}
	}
	for (const hit of likeHits) {
		rrfScores.set(hit.id, (rrfScores.get(hit.id) ?? 0) + 0.9 / (RRF_K + hit.rank));
	}

	// 限制单次 IN 参数上限 ≤80，避免超过 D1 单语句 100 绑定参数上限触发 HTTP 500
	const candidateIds = Array.from(rrfScores.entries())
		.sort((a, b) => b[1] - a[1])
		.slice(0, 80)
		.map(([id]) => id);
	if (candidateIds.length === 0) return [];

	// 4. 批量回查元数据并叠加精确过滤、重要度、时间衰减与命中强化
	const placeholders = candidateIds.map(() => "?").join(",");
	const rowsRes = await db
		.prepare(
			`SELECT id, legacy_path, scope, tier, title, summary, content, tags_json,
			        salience, status, confidence, importance, version,
			        source_device, source_agent, access_count, updated_at
			 FROM memories WHERE id IN (${placeholders})`,
		)
		.bind(...candidateIds)
		.all<RawMemoryRow>();

	const nowMs = Date.now();
	const qLower = opts.query.trim().toLowerCase();
	const wantTags = (opts.tags ?? []).map((t) => t.toLowerCase());

	const scored: MemoryIndexCard[] = [];
	for (const row of rowsRes.results ?? []) {
		if (!opts.includeArchived && row.status !== "active") continue;
		if (opts.scopes && opts.scopes.length > 0 && !opts.scopes.includes(row.scope)) continue;
		if (opts.tiers && opts.tiers.length > 0 && !opts.tiers.includes(row.tier)) continue;

		const tags = safeParseTags(row.tags_json);
		if (wantTags.length > 0) {
			const lowerTags = tags.map((t) => t.toLowerCase());
			if (!wantTags.some((wt) => lowerTags.includes(wt))) continue;
		}

		let score = rrfScores.get(row.id) ?? 0;

		// 精确命中标题/旧路径/正文大幅加权（保证精确报错码、标识符、专有名词必排第一）
		if (row.title.toLowerCase().includes(qLower) || (row.legacy_path?.toLowerCase().includes(qLower) ?? false)) {
			score *= 2.4;
		} else if (row.summary.toLowerCase().includes(qLower) || row.content.toLowerCase().includes(qLower)) {
			score *= 1.85;
		}

		// 重要度与 salience 加权
		const salienceFactor = row.salience === 1 ? 1.18 : row.salience === 2 ? 1.0 : 0.88;
		const importanceFactor = 0.88 + row.importance * 0.05;

		// 时间衰减（L0 与 salience=1 核心记忆免衰减）
		let recencyFactor = 1.0;
		if (row.tier !== "L0" && row.salience > 1) {
			const ageDays = Math.max(0, (nowMs - Date.parse(row.updated_at)) / 86_400_000);
			recencyFactor = 0.82 + 0.18 * Math.exp(-ageDays / 90);
		}

		// 命中频次轻微强化
		const accessFactor = 1 + Math.min(0.15, Math.log1p(row.access_count) * 0.03);

		const finalScore = Number((score * salienceFactor * importanceFactor * recencyFactor * accessFactor).toFixed(5));

		const card: MemoryIndexCard = {
			id: row.id,
			legacy_path: row.legacy_path,
			scope: row.scope,
			tier: row.tier,
			title: row.title,
			summary: row.summary,
			tags,
			salience: row.salience,
			status: row.status,
			confidence: row.confidence,
			importance: row.importance,
			version: row.version,
			source_device: row.source_device,
			source_agent: row.source_agent,
			updated_at: row.updated_at,
			score: finalScore,
		};
		if (opts.includeContent) {
			card.content = row.content;
		}
		scored.push(card);
	}

	scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
	return scored.slice(0, topK);
}

function safeParseTags(raw: string): string[] {
	try {
		const v = JSON.parse(raw);
		return Array.isArray(v) ? v.map(String) : [];
	} catch {
		return [];
	}
}
