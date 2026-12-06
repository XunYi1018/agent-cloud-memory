/**
 * 敏感凭据硬拦截器（DLP Guard）
 * 阻止 API Key、私钥、OAuth Secret、JWT、明文密码等写入云端记忆或资产表；
 * 同时放行路径引用（如 ~/.config/mineru/env）与占位符（如 xxx / <token> / AQ.Ab8RN6…）。
 */

export interface DlpFinding {
	rule: string;
	preview: string;
}

export interface DlpResult {
	blocked: boolean;
	findings: DlpFinding[];
}

interface DlpRule {
	name: string;
	pattern: RegExp;
}

const DLP_RULES: DlpRule[] = [
	{
		name: "pem_private_key",
		pattern: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/g,
	},
	{
		name: "openai_or_llm_sk_key",
		pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
	},
	{
		name: "github_token",
		pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g,
	},
	{
		name: "aws_access_key_id",
		pattern: /\bAKIA[0-9A-Z]{16}\b/g,
	},
	{
		name: "google_api_key",
		pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g,
	},
	{
		name: "google_oauth_secret",
		pattern: /\bGOCSPX-[0-9A-Za-z_-]{16,}\b/g,
	},
	{
		name: "gemini_aq_key",
		pattern: /\bAQ\.Ab8[0-9A-Za-z_-]{18,}\b/g,
	},
	{
		name: "telegram_bot_token",
		pattern: /\b\d{8,10}:AA[A-Za-z0-9_-]{28,}\b/g,
	},
	{
		name: "slack_token",
		pattern: /\bxox[baprs]-[0-9A-Za-z-]{16,}\b/g,
	},
	{
		name: "cloudflare_or_memory_bearer_secret",
		pattern: /\bacm_[a-z0-9]+_[A-Za-z0-9_-]{24,}\b/g,
	},
	{
		name: "jwt_token",
		pattern: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\b/g,
	},
	{
		name: "explicit_secret_assignment",
		pattern:
			/(?:^|[\s,;{])(?:password|passwd|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key)\s*[:=]\s*["']?([A-Za-z0-9._/+=-]{18,})["']?/gi,
	},
];

function isPlaceholder(sample: string): boolean {
	const s = sample.trim().toLowerCase();
	return (
		s.includes("...") ||
		s.includes("…") ||
		s.includes("xxx") ||
		s.includes("redacted") ||
		s.includes("placeholder") ||
		s.includes("your_") ||
		s.includes("<") ||
		s.startsWith("~/") ||
		s.startsWith("/") ||
		s.startsWith("c:\\") ||
		s.startsWith("https://") ||
		s.startsWith("http://")
	);
}

function maskPreview(raw: string): string {
	const trimmed = raw.trim();
	if (trimmed.length <= 10) return "***";
	return `${trimmed.slice(0, 6)}***${trimmed.slice(-4)}`;
}

export function scanForSecrets(texts: Array<string | undefined | null>): DlpResult {
	const findings: DlpFinding[] = [];
	const seen = new Set<string>();

	for (const text of texts) {
		if (!text) continue;
		for (const rule of DLP_RULES) {
			rule.pattern.lastIndex = 0;
			let match: RegExpExecArray | null;
			while ((match = rule.pattern.exec(text)) !== null) {
				const candidate = match[1] ?? match[0];
				if (isPlaceholder(candidate)) continue;
				const key = `${rule.name}:${maskPreview(candidate)}`;
				if (seen.has(key)) continue;
				seen.add(key);
				findings.push({
					rule: rule.name,
					preview: maskPreview(candidate),
				});
			}
		}
	}

	return {
		blocked: findings.length > 0,
		findings,
	};
}
