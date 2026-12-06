import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const nodeProcess = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
const isTest = Boolean(nodeProcess?.env?.VITEST);

// 可通过环境变量覆盖，或直接改为你自己的域名与 D1 Database ID：
// - ACM_DOMAIN: 自定义域名（例如 mem.example.com）；留空时默认启用 *.workers.dev
// - ACM_D1_DATABASE_ID: 执行 `cf d1 create agent-cloud-memory-db` 后返回的 UUID
const customDomain = nodeProcess?.env?.ACM_DOMAIN?.trim();
const d1DatabaseId = nodeProcess?.env?.ACM_D1_DATABASE_ID?.trim() || "REPLACE_WITH_YOUR_D1_DATABASE_ID";

export default defineConfig({
	worker: {
		name: "agent-cloud-memory",
		compatibilityDate: "2026-12-04",
		entrypoint,
		workersDev: !customDomain,
		previewUrls: false,
		...(customDomain
			? {
					domains: [
						// 支持配置多个自定义域名，未来更换域名时只需在此追加新域名并部署，即可零停机平滑迁移
						{ hostname: customDomain, production: true, previews: false },
					],
				}
			: {}),
		triggers: [
			// 每日 UTC 19:00（北京时间次日 03:00）执行后台整理、TTL 清理、离线巡检与 R2 全量快照备份
			triggers.scheduled({ schedule: "0 19 * * *" }),
		],
		observability: {
			enabled: true,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				invocationLogs: true,
				persist: true,
			},
			traces: {
				enabled: true,
				headSamplingRate: 1,
				persist: true,
			},
		},
		exports: {
			MemoryHub: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			DB: bindings.d1({
				name: "agent-cloud-memory-db",
				id: d1DatabaseId,
			}),
			VEC: isTest
				? undefined
				: bindings.vectorize({
						name: "agent-cloud-memory-vec",
					}),
			BACKUPS: bindings.r2({
				name: "agent-cloud-memory-backups",
			}),
			AI: isTest ? undefined : bindings.ai(),
			HUB: bindings.durableObject({
				worker: "agent-cloud-memory",
				exportName: "MemoryHub",
			}),
			ADMIN_PASSWORD: bindings.secret(),
			BOOTSTRAP_ADMIN_TOKEN: bindings.secret(),
			APP_ENV: bindings.text(isTest ? "test" : "production"),
		},
	},
});
