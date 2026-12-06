/**
 * Web Crypto 安全工具集（恒定时间比对、SHA-256、PKCE S256、安全随机令牌与 ULID）
 */

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export async function sha256Bytes(input: string): Promise<Uint8Array> {
	const data = new TextEncoder().encode(input);
	const digest = await crypto.subtle.digest("SHA-256", data);
	return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
	const bytes = await sha256Bytes(input);
	return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) {
		binary += String.fromCharCode(b);
	}
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export async function sha256Base64Url(input: string): Promise<string> {
	const bytes = await sha256Bytes(input);
	return base64UrlEncode(bytes);
}

export function randomToken(byteLength = 32): string {
	const bytes = new Uint8Array(byteLength);
	crypto.getRandomValues(bytes);
	return base64UrlEncode(bytes);
}

/** 恒定时间字符串比对：先分别 SHA-256 到固定 32 字节再使用 Web Crypto timingSafeEqual，避免泄露长度与逐字节时序 */
export async function timingSafeEqualStr(a: string, b: string): Promise<boolean> {
	const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
	return crypto.subtle.timingSafeEqual(ha, hb);
}

/** 生成按时间字典序递增的 26 位 ULID（全程使用 crypto.getRandomValues） */
export function generateUlid(nowMs = Date.now()): string {
	let ts = Math.max(0, Math.floor(nowMs));
	const timeChars = new Array<string>(10);
	for (let i = 9; i >= 0; i--) {
		timeChars[i] = CROCKFORD_BASE32[ts % 32]!;
		ts = Math.floor(ts / 32);
	}
	const randBytes = new Uint8Array(16);
	crypto.getRandomValues(randBytes);
	let randChars = "";
	for (let i = 0; i < 16; i++) {
		randChars += CROCKFORD_BASE32[randBytes[i]! & 31]!;
	}
	return timeChars.join("") + randChars;
}

export function nowIso(): string {
	return new Date().toISOString();
}
