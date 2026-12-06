import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					ADMIN_PASSWORD: "test-admin-password-2026",
					BOOTSTRAP_ADMIN_TOKEN: "acm_test_bootstrap_admin_token_001",
					APP_ENV: "test",
				},
			},
		}),
	],
});
