import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";

const ADMIN_TOKEN = "acm_test_bootstrap_admin_token_001";
const AUTH = {
	Authorization: `Bearer ${ADMIN_TOKEN}`,
	"Content-Type": "application/json",
};

describe("L0.5 资产与能力地图 + Durable Object 实时中枢与跨端交接", () => {
	it("登记四端设备与能力资产、上报心跳、热启动返回全貌并推进 global_rev 增量事件", async () => {
		// 1. 登记电脑与手机节点
		const devPc = await SELF.fetch("https://mem.example.com/api/v1/inventory/devices/pc", {
			method: "PUT",
			headers: AUTH,
			body: JSON.stringify({
				display_name: "Windows Workstation (DevBox)",
				device_type: "pc",
				os: "Windows 11 Pro",
				tailscale_name: "devbox",
				specs_summary: "16GB RAM / 256GB 可用",
				capabilities: ["pc-mcp", "chrome-mcp", "video-editor", "ide"],
				agents: ["antigravity", "claude-code", "codex"],
				local_roots: ["workspace/projects"],
			}),
		});
		expect(devPc.status).toBe(200);

		// 2. 登记一个能力资产
		const assetRes = await SELF.fetch("https://mem.example.com/api/v1/inventory/assets/mcp-office", {
			method: "PUT",
			headers: AUTH,
			body: JSON.stringify({
				kind: "mcp_endpoint",
				name: "office-mcp.example.com",
				owner_device_id: "vps",
				location_ref: "https://office-mcp.example.com/mcp",
				what_it_can_do: "生成/编辑/转换 PDF、PPTX、DOCX、XLSX 并执行公式重算与页面视觉检查",
				constraints: "独立 OAuth 2.1 令牌隔离",
				tags: ["office", "pdf", "mcp"],
			}),
		});
		expect(assetRes.status).toBe(200);

		// 3. 上报手机端心跳
		const hb = await SELF.fetch("https://mem.example.com/api/v1/inventory/heartbeat", {
			method: "POST",
			headers: { ...AUTH, "X-Device-Id": "mi", "X-Agent-Id": "pi" },
			body: JSON.stringify({
				device_id: "mi",
				status: "online",
				specs_summary: "Android Phone / 12GB RAM / 256GB 可用",
			}),
		});
		expect(hb.status).toBe(200);
		const hbData = (await hb.json()) as { rev: number; status: string };
		expect(hbData.rev).toBeGreaterThan(0);

		// 4. 手机写一条交接给 pc 的任务
		const hf = await SELF.fetch("https://mem.example.com/api/v1/handoffs", {
			method: "POST",
			headers: { ...AUTH, "X-Device-Id": "mi", "X-Agent-Id": "pi" },
			body: JSON.stringify({
				action: "write",
				task_id: "pack-jingluo",
				target_device: "pc",
				next_owner: "antigravity",
				summary: "回家后在电脑上打包经络图谱最新版本",
				open_items: ["核对数据文件", "部署到 atlas.example.com"],
			}),
		});
		expect(hf.status).toBe(200);

		// 5. 任意新端调用 bootstrap，一键看到设备、资产与待办交接
		const boot = await SELF.fetch("https://mem.example.com/api/v1/bootstrap?device_id=pad", {
			headers: AUTH,
		});
		expect(boot.status).toBe(200);
		const bootJson = (await boot.json()) as {
			current_rev: number;
			inventory: { devices: Array<{ device_id: string }>; assets_by_kind: Record<string, unknown[]> };
			open_handoffs: Array<{ scope: string }>;
		};
		expect(bootJson.current_rev).toBeGreaterThanOrEqual(hbData.rev);
		expect(bootJson.inventory.devices.some((d) => d.device_id === "pc")).toBe(true);
		expect(bootJson.inventory.assets_by_kind.mcp_endpoint?.length).toBeGreaterThanOrEqual(1);
		expect(bootJson.open_handoffs.some((h) => h.scope === "task:pack-jingluo")).toBe(true);
		// 默认 max_tokens=1000 走紧凑模式，不含冗长 can_do/specs；传大预算则返回完整详情
		expect((bootJson.inventory.devices[0] as Record<string, unknown>).specs).toBeUndefined();
		const bootDetailed = await SELF.fetch("https://mem.example.com/api/v1/bootstrap?device_id=pad&max_tokens=4000", {
			headers: AUTH,
		});
		expect(bootDetailed.status).toBe(200);
		const bootDetailedJson = (await bootDetailed.json()) as {
			inventory: { devices: Array<{ specs?: string }> };
		};
		expect(bootDetailedJson.inventory.devices[0]?.specs).toBeDefined();

		// 6. 增量事件拉取 delta sync
		const delta = await SELF.fetch("https://mem.example.com/api/v1/events/delta?since_rev=0", {
			headers: AUTH,
		});
		expect(delta.status).toBe(200);
		const deltaJson = (await delta.json()) as { current_rev: number; events: Array<{ eventType: string }> };
		expect(deltaJson.events.length).toBeGreaterThanOrEqual(3);
	});
});
