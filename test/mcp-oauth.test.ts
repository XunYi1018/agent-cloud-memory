import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { sha256Base64Url } from "../src/security/crypto.ts";

const ADMIN_TOKEN = "acm_test_bootstrap_admin_token_001";
const ADMIN_PASS = "test-admin-password-2026";

async function callMcp(token: string, body: unknown, host = "https://mem.example.com") {
	return SELF.fetch(`${host}/mcp`, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

describe("MCP 8 工具、旧参数兼容、OAuth 2.1 与多端令牌隔离", () => {
	it("完整 OAuth 2.1（发现元数据 + RFC 7591 注册 + PKCE S256 授权 + 刷新轮换）", async () => {
		// 1. 发现文档动态适配 Host（测试 mem.example.com）
		const prm = await SELF.fetch("https://mem.example.com/.well-known/oauth-protected-resource/mcp");
		expect(prm.status).toBe(200);
		const prmJson = (await prm.json()) as { resource: string; authorization_servers: string[] };
		expect(prmJson.resource).toBe("https://mem.example.com/mcp");
		expect(prmJson.authorization_servers[0]).toBe("https://mem.example.com");

		// 2. 动态客户端注册
		const reg = await SELF.fetch("https://mem.example.com/register", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				client_name: "Test Mobile MCP App",
				redirect_uris: ["https://client.example.com/callback"],
			}),
		});
		expect(reg.status).toBe(201);
		const regJson = (await reg.json()) as { client_id: string };
		expect(regJson.client_id).toBeTruthy();

		// 3. GET /authorize 展示登录页并提取 req_id / csrf_token
		const verifier = "verifier-secret-string-for-pkce-s256-check-1234567890";
		const challenge = await sha256Base64Url(verifier);
		const authUrl = new URL("https://mem.example.com/authorize");
		authUrl.searchParams.set("response_type", "code");
		authUrl.searchParams.set("client_id", regJson.client_id);
		authUrl.searchParams.set("redirect_uri", "https://client.example.com/callback");
		authUrl.searchParams.set("code_challenge", challenge);
		authUrl.searchParams.set("code_challenge_method", "S256");
		authUrl.searchParams.set("state", "st-999");

		const getAuth = await SELF.fetch(authUrl.toString());
		expect(getAuth.status).toBe(200);
		const html = await getAuth.text();
		const reqId = html.match(/name="req_id"\s+value="([^"]+)"/)?.[1];
		const csrf = html.match(/name="csrf_token"\s+value="([^"]+)"/)?.[1];
		expect(reqId).toBeTruthy();
		expect(csrf).toBeTruthy();

		// 4. 错误口令被拒绝（401）
		const badPost = await SELF.fetch("https://mem.example.com/authorize", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				req_id: reqId!,
				csrf_token: csrf!,
				password: "wrong-password",
				device_label: "mi",
			}),
		});
		expect(badPost.status).toBe(401);

		// 5. 正确口令重定向带回 code
		const okPost = await SELF.fetch("https://mem.example.com/authorize", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				req_id: reqId!,
				csrf_token: csrf!,
				password: ADMIN_PASS,
				device_label: "mi",
			}),
			redirect: "manual",
		});
		expect(okPost.status).toBe(302);
		const loc = new URL(okPost.headers.get("Location")!);
		const code = loc.searchParams.get("code");
		expect(code).toBeTruthy();
		expect(loc.searchParams.get("state")).toBe("st-999");

		// 6. 换取 Access Token + Refresh Token 并调用 MCP initialize
		const tokRes = await SELF.fetch("https://mem.example.com/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: code!,
				client_id: regJson.client_id,
				redirect_uri: "https://client.example.com/callback",
				code_verifier: verifier,
			}),
		});
		expect(tokRes.status).toBe(200);
		const tokJson = (await tokRes.json()) as { access_token: string; refresh_token: string };
		expect(tokJson.access_token).toBeTruthy();

		const mcpInit = await callMcp(tokJson.access_token, {
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: "2025-03-26" },
		});
		expect(mcpInit.status).toBe(200);
		const initBody = (await mcpInit.json()) as { result: { serverInfo: { name: string } } };
		expect(initBody.result.serverInfo.name).toBe("agent-cloud-memory");

		// 7. Refresh Token 轮换
		const refRes = await SELF.fetch("https://mem.example.com/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "refresh_token",
				refresh_token: tokJson.refresh_token,
				client_id: regJson.client_id,
			}),
		});
		expect(refRes.status).toBe(200);
		const refJson = (await refRes.json()) as { access_token: string };
		expect(refJson.access_token).not.toBe(tokJson.access_token);
	});

	it("MCP 8 个工具与旧 memory-mcp 参数兼容 + 单设备令牌秒级吊销与只读隔离", async () => {
		// 1. 签发手机端 writer 令牌与只读 workbuddy 令牌
		const mintMi = await SELF.fetch("https://mem.example.com/api/v1/tokens", {
			method: "POST",
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
			body: JSON.stringify({ label: "Android Phone Agent", device_id: "phone", agent_id: "cli", role: "writer" }),
		});
		expect(mintMi.status).toBe(201);
		const miToken = ((await mintMi.json()) as { token: { token_id: string; raw_token: string } }).token;

		const mintRo = await SELF.fetch("https://mem.example.com/api/v1/tokens", {
			method: "POST",
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, "Content-Type": "application/json" },
			body: JSON.stringify({ label: "WorkBuddy 只读", device_id: "pc", agent_id: "workbuddy", role: "readonly" }),
		});
		const roToken = ((await mintRo.json()) as { token: { raw_token: string } }).token;

		// 2. 验证 MCP tools/list 返回全部 8 工具
		const listRes = await callMcp(miToken.raw_token, { jsonrpc: "2.0", id: 2, method: "tools/list" });
		const listJson = (await listRes.json()) as { result: { tools: Array<{ name: string }> } };
		const names = listJson.result.tools.map((t) => t.name);
		expect(names).toEqual([
			"memory_bootstrap",
			"memory_inventory",
			"memory_recall",
			"memory_get",
			"memory_remember",
			"memory_update",
			"memory_forget",
			"memory_handoff",
		]);

		// 3. 手机端用旧 memory-mcp 风格参数（page_path + salience）直写 global 记忆 -> 直接生效 active
		const remRes = await callMcp(miToken.raw_token, {
			jsonrpc: "2.0",
			id: 3,
			method: "tools/call",
			params: {
				name: "memory_remember",
				arguments: {
					page_path: "user/mobile-note.md",
					title: "手机端直接写入测试",
					summary: "验证手机端直写 global 生效",
					content: "移动端写入的新规则，桌面端和平板端应立刻可见。",
					salience: 1,
				},
			},
		});
		const remData = JSON.parse(
			((await remRes.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
		) as { ok: boolean; memory: { status: string; source_device: string } };
		expect(remData.ok).toBe(true);
		expect(remData.memory.status).toBe("active");
		expect(remData.memory.source_device).toBe("mi");

		// 4. 只读令牌可以按旧 page 参数读取，但禁止写入
		const roRead = await callMcp(roToken.raw_token, {
			jsonrpc: "2.0",
			id: 4,
			method: "tools/call",
			params: { name: "memory_recall", arguments: { page: "user/mobile-note.md" } },
		});
		const roReadJson = JSON.parse(
			((await roRead.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text,
		) as { mode: string; memory: { title: string } };
		expect(roReadJson.mode).toBe("page");
		expect(roReadJson.memory.title).toBe("手机端直接写入测试");

		const roWrite = await callMcp(roToken.raw_token, {
			jsonrpc: "2.0",
			id: 5,
			method: "tools/call",
			params: {
				name: "memory_remember",
				arguments: { title: "非法写入", content: "只读角色不应成功" },
			},
		});
		const roWriteOuter = (await roWrite.json()) as { result: { isError: boolean } };
		expect(roWriteOuter.result.isError).toBe(true);

		// 5. 吊销手机令牌后，手机立即返回 401，而只读令牌不受影响
		const revRes = await SELF.fetch(`https://mem.example.com/api/v1/tokens/${miToken.token_id}`, {
			method: "DELETE",
			headers: { Authorization: `Bearer ${ADMIN_TOKEN}` },
		});
		expect(revRes.status).toBe(200);

		const miAfterRevoke = await callMcp(miToken.raw_token, { jsonrpc: "2.0", id: 6, method: "ping" });
		expect(miAfterRevoke.status).toBe(401);

		const roStillWorks = await callMcp(roToken.raw_token, { jsonrpc: "2.0", id: 7, method: "ping" });
		expect(roStillWorks.status).toBe(200);
	});
});
