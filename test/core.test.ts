import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { buildFtsMatchQuery, tokenizeForFts } from "../src/search/tokenizer.ts";
import { scanForSecrets } from "../src/security/dlp.ts";

const ADMIN_TOKEN = "acm_test_bootstrap_admin_token_001";
const AUTH = {
	Authorization: `Bearer ${ADMIN_TOKEN}`,
	"Content-Type": "application/json",
};

describe("核心引擎：分词、DLP、混合检索、乐观锁与回滚", () => {
	it("中英文双轨分词能正确拆解中文 2-gram 与代码标识符", () => {
		const tokens = tokenizeForFts("人体经络腧穴图谱 PcMcpAgent draft_info.json 41020");
		expect(tokens).toContain("经络");
		expect(tokens).toContain("图谱");
		expect(tokens).toContain("pcmcpagent");
		expect(tokens).toContain("draft");
		expect(tokens).toContain("41020");

		const fts = buildFtsMatchQuery('报错: "draft_info.json" 经络-图谱');
		expect(fts).toBeTruthy();
		expect(fts).toContain('"经络"');
		expect(fts).toContain('"draft"');
	});

	it("DLP 硬拦截真实密钥/私钥/JWT，但放行路径引用与脱敏占位符", () => {
		const blockedKey = scanForSecrets(["我的密钥是 sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"]);
		expect(blockedKey.blocked).toBe(true);

		const blockedPem = scanForSecrets(["-----BEGIN OPENSSH PRIVATE KEY-----\nabc"]);
		expect(blockedPem.blocked).toBe(true);

		const blockedGh = scanForSecrets(["token: ghp_1234567890abcdefghijklmnopQRSTUV"]);
		expect(blockedGh.blocked).toBe(true);

		const allowedPaths = scanForSecrets([
			"凭据保存于 ~/.config/mineru/env 与 ~/.config/gemini-api/config.yaml",
			"旧笔记提到脱敏前缀 AQ.Ab8RN6… 与 GOCSPX-…",
		]);
		expect(allowedPaths.blocked).toBe(false);
	});

	it("记忆写入、混合检索、幂等去重、乐观锁冲突与版本回滚全链路通过", async () => {
		// 1. 正常写入
		const createRes = await SELF.fetch("https://mem.example.com/api/v1/memories", {
			method: "POST",
			headers: { ...AUTH, "X-Device-Id": "pc", "X-Agent-Id": "antigravity" },
			body: JSON.stringify({
				title: "剪映草稿 draft_info.json 修复经验",
				summary: "Windows 下剪映 5.9+ 必须校准 draft_info.json 编码与路径",
				content: "遇到剪映导入字幕乱码或 41020 报错时，确保 UTF-8 无 BOM 并校验相对路径。",
				tier: "L1",
				scope: "global",
				tags: ["jianying", "windows"],
				idempotency_key: "idem-jy-001",
			}),
		});
		expect(createRes.status).toBe(200);
		const created = (await createRes.json()) as { ok: boolean; action: string; memory: { id: string; version: number } };
		expect(created.ok).toBe(true);
		expect(created.action).toBe("created");
		const memId = created.memory.id;

		// 2. 幂等重放不会重复入库
		const replayRes = await SELF.fetch("https://mem.example.com/api/v1/memories", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({
				title: "重复标题",
				content: "重复内容",
				idempotency_key: "idem-jy-001",
			}),
		});
		const replayed = (await replayRes.json()) as { action: string; memory: { id: string } };
		expect(replayed.action).toBe("idempotent_replay");
		expect(replayed.memory.id).toBe(memId);

		// 3. DLP 拦截敏感写入
		const dlpRes = await SELF.fetch("https://mem.example.com/api/v1/memories", {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({
				title: "测试泄露",
				content: "请记住这个密钥 AIzaSyD1234567890abcdefghijkLMNOPQRSTUVWX",
			}),
		});
		expect(dlpRes.status).toBe(400);

		// 4. 中英文混合检索（分别用中文词和代码文件名搜索）
		const qZh = await SELF.fetch("https://mem.example.com/api/v1/recall?q=" + encodeURIComponent("剪映字幕乱码"), {
			headers: AUTH,
		});
		const zhData = (await qZh.json()) as { results: Array<{ id: string }> };
		expect(zhData.results.some((r) => r.id === memId)).toBe(true);

		const qCode = await SELF.fetch("https://mem.example.com/api/v1/recall?q=draft_info.json", {
			headers: AUTH,
		});
		const codeData = (await qCode.json()) as { results: Array<{ id: string }> };
		expect(codeData.results.some((r) => r.id === memId)).toBe(true);

		// 5. 乐观锁更新成功（v1 -> v2）与旧版本冲突拦截（409）
		const updOk = await SELF.fetch(`https://mem.example.com/api/v1/memories/${memId}`, {
			method: "PATCH",
			headers: AUTH,
			body: JSON.stringify({
				expected_version: 1,
				reason: "补充新版本结论",
				patch: { content: "第二版内容：已支持剪映 6.0 架构并自动校验编码。" },
			}),
		});
		expect(updOk.status).toBe(200);
		const updData = (await updOk.json()) as { memory: { version: number; content: string } };
		expect(updData.memory.version).toBe(2);

		const updConflict = await SELF.fetch(`https://mem.example.com/api/v1/memories/${memId}`, {
			method: "PATCH",
			headers: AUTH,
			body: JSON.stringify({
				expected_version: 1,
				patch: { content: "并发覆盖尝试" },
			}),
		});
		expect(updConflict.status).toBe(409);

		// 6. 版本回滚至 v1（生成 v3）
		const rbRes = await SELF.fetch(`https://mem.example.com/api/v1/memories/${memId}/rollback`, {
			method: "POST",
			headers: AUTH,
			body: JSON.stringify({ target_version: 1, reason: "测试回滚" }),
		});
		expect(rbRes.status).toBe(200);
		const rbData = (await rbRes.json()) as { memory: { version: number; content: string } };
		expect(rbData.memory.version).toBe(3);
		expect(rbData.memory.content).toContain("41020");

		// 7. 导出全量快照
		const expRes = await SELF.fetch("https://mem.example.com/api/v1/export", { headers: AUTH });
		expect(expRes.status).toBe(200);
		const expData = (await expRes.json()) as { memories: Array<{ id: string }> };
		expect(expData.memories.some((m) => m.id === memId)).toBe(true);
	});
});
