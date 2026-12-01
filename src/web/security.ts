/**
 * Web 层通用安全工具: 客户端 IP、Origin 校验、滑动窗口限流、高德代理路径白名单。
 * 保持纯函数/无 I/O, 便于单元测试; HTTP 编排留给 server.ts。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export type RequestInfo = {
	headers: IncomingHttpHeaders;
	socket?: { remoteAddress?: string };
};

/** 浏览器实际访问本站的来源 (兼容反向代理的 X-Forwarded-Proto / Host) */
export function requestOrigin(req: RequestInfo, fallback: string): string {
	const proto = String(req.headers["x-forwarded-proto"] ?? "http").split(",")[0].trim();
	const host = String(req.headers["x-forwarded-host"] ?? req.headers.host ?? fallback).split(",")[0].trim();
	return `${proto}://${host}`;
}

/**
 * 客户端 IP。只有显式信任反向代理时才读取 X-Forwarded-For / X-Real-IP,
 * 否则攻击者可以伪造这些头绕过按 IP 限流。
 */
export function clientIp(req: RequestInfo, trustProxy = false): string {
	if (trustProxy) {
		const xff = req.headers["x-forwarded-for"];
		const first = (Array.isArray(xff) ? xff[0] : xff)?.split(",")[0]?.trim();
		if (first) return first;
		const real = req.headers["x-real-ip"];
		const realIp = (Array.isArray(real) ? real[0] : real)?.trim();
		if (realIp) return realIp;
	}
	const addr = req.socket?.remoteAddress ?? "unknown";
	return addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;
}

/** 规范化 Origin, 非法值返回 null */
export function normalizeOrigin(value: string): string | null {
	try {
		const u = new URL(value);
		if (u.protocol !== "http:" && u.protocol !== "https:") return null;
		return `${u.protocol}//${u.host}`;
	} catch {
		return null;
	}
}

/** 从 Origin / Referer 取浏览器来源; 都缺失或非法时返回 null */
export function requestOriginHeader(headers: IncomingHttpHeaders): string | null {
	const origin = headers.origin;
	if (typeof origin === "string" && origin.trim() && origin.trim() !== "null") {
		return normalizeOrigin(origin.trim());
	}
	const referer = headers.referer;
	if (typeof referer === "string" && referer.trim()) {
		try {
			return new URL(referer.trim()).origin;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * 是否允许该浏览器来源访问。
 * - 配置了 allowlist 时只允许精确匹配;
 * - 未配置时默认只允许本机 (localhost / 127.0.0.1 / ::1), 公网部署必须显式配置。
 */
export function isOriginAllowed(origin: string | null, allowedOrigins: string[]): boolean {
	if (!origin) return false;
	const normalized = normalizeOrigin(origin);
	if (!normalized) return false;
	const configured = allowedOrigins.map(normalizeOrigin).filter((v): v is string => Boolean(v));
	if (configured.length > 0) return configured.includes(normalized);
	const host = new URL(normalized).hostname;
	return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function safeEqual(a: string, b: string): boolean {
	// 先做定长哈希再比较, 避免长度/内容泄露的时序差异
	return timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
}

/** 校验 HTTP Basic Auth; header 为空或格式不对时返回 false */
export function basicAuthOk(header: string | undefined, user: string, pass: string): boolean {
	if (!header) return false;
	const match = /^Basic\s+(.+)$/i.exec(header.trim());
	if (!match) return false;
	let decoded: string;
	try {
		decoded = Buffer.from(match[1]!, "base64").toString("utf-8");
	} catch {
		return false;
	}
	const sep = decoded.indexOf(":");
	if (sep < 0) return false;
	const gotUser = decoded.slice(0, sep);
	const gotPass = decoded.slice(sep + 1);
	return safeEqual(gotUser, user) && safeEqual(gotPass, pass);
}

/** 解析 Cookie 头; 忽略非法编码, 不抛异常 */
export function parseCookies(header: string | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	if (!header) return out;
	for (const part of header.split(";")) {
		const i = part.indexOf("=");
		if (i <= 0) continue;
		const name = part.slice(0, i).trim();
		const value = part.slice(i + 1).trim();
		if (!name) continue;
		try {
			out[name] = decodeURIComponent(value);
		} catch {
			out[name] = value;
		}
	}
	return out;
}

/** 生成 Set-Cookie 值; 默认 HttpOnly + SameSite=Lax + 30 天 */
export function serializeCookie(
	name: string,
	value: string,
	opts: { maxAgeSeconds?: number; secure?: boolean; sameSite?: "Lax" | "Strict" | "None"; path?: string; httpOnly?: boolean } = {},
): string {
	const parts = [
		`${name}=${encodeURIComponent(value)}`,
		`Path=${opts.path ?? "/"}`,
		`Max-Age=${opts.maxAgeSeconds ?? 30 * 24 * 60 * 60}`,
		`SameSite=${opts.sameSite ?? "Lax"}`,
	];
	if (opts.httpOnly !== false) parts.push("HttpOnly");
	if (opts.secure) parts.push("Secure");
	return parts.join("; ");
}

export function isLoopbackAddress(addr: string | undefined): boolean {
	if (!addr) return false;
	const a = addr.startsWith("::ffff:") ? addr.slice("::ffff:".length) : addr;
	return a === "::1" || a === "[::1]" || a.startsWith("127.");
}

/**
 * 是否是本机直接访问 (未经反向代理): 用于只在本机兼容阶段 B 之前的无归属会话。
 * 只要出现任何 X-Forwarded-* / X-Real-IP 就视为经代理, 避免代理后的公网访客被误判为本机。
 */
export function isDirectLocalRequest(req: RequestInfo): boolean {
	if (!isLoopbackAddress(req.socket?.remoteAddress)) return false;
	return !Object.keys(req.headers).some((k) => k.startsWith("x-forwarded-") || k === "x-real-ip");
}

/** 简单滑动窗口限流器: 每个 key 在 windowMs 内最多 limit 次; 内存随活跃 key 数量增长, 过期记录自动清理。 */
export class SlidingWindowRateLimiter {
	private readonly hits = new Map<string, number[]>();

	constructor(
		private readonly limit: number,
		private readonly windowMs: number,
	) {
		if (limit <= 0 || windowMs <= 0) throw new Error("limit 与 windowMs 必须为正数");
	}

	/** 记录一次请求并返回是否放行; now 仅用于测试。 */
	allow(key: string, now = Date.now()): boolean {
		const since = now - this.windowMs;
		const timestamps = (this.hits.get(key) ?? []).filter((t) => t > since);
		if (timestamps.length >= this.limit) {
			this.hits.set(key, timestamps);
			return false;
		}
		timestamps.push(now);
		this.hits.set(key, timestamps);
		// 防止长期运行时 Map 无限增长: 超过阈值时清理已过期的 key
		if (this.hits.size > 10_000) {
			for (const [k, ts] of this.hits) {
				const alive = ts.filter((t) => t > since);
				if (alive.length === 0) this.hits.delete(k);
				else this.hits.set(k, alive);
			}
		}
		return true;
	}

	/** 距离窗口内最早记录过期还需多少毫秒 (用于 Retry-After) */
	retryAfterMs(key: string, now = Date.now()): number {
		const oldest = this.hits.get(key)?.[0];
		if (oldest === undefined) return 0;
		return Math.max(0, oldest + this.windowMs - now);
	}
}

// ---------------- 高德 JS API 安全密钥代理白名单 ----------------

const AMAP_PROXY_RULES: { pattern: RegExp; host: string }[] = [
	// 地图样式 / 矢量底图 (高德 JS API 2.0 渲染必需)
	{ pattern: /^\/v4\/map\/styles(?:\/|$)/, host: "https://webapi.amap.com" },
	{ pattern: /^\/v3\/vectormap(?:\/|$)/, host: "https://fmap01.amap.com" },
	// 前端插件: PlaceSearch / 输入提示
	{ pattern: /^\/v3\/place\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v5\/place\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v3\/assistant\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v5\/assistant\//, host: "https://restapi.amap.com" },
	// 前端插件: Driving / Walking / Transfer / Riding
	{ pattern: /^\/v3\/direction\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v5\/direction\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v4\/direction\/bicycling(?:\/|$)/, host: "https://restapi.amap.com" },
	{ pattern: /^\/v3\/distance(?:\/|$)/, host: "https://restapi.amap.com" },
	// 辅助接口: 地理编码 / IP 定位 / 天气 / 公交
	{ pattern: /^\/v3\/geocode\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v5\/geocode\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v3\/ip$/, host: "https://restapi.amap.com" },
	{ pattern: /^\/v3\/weather\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v3\/bus\//, host: "https://restapi.amap.com" },
	{ pattern: /^\/v5\/bus\//, host: "https://restapi.amap.com" },
];

/**
 * 校验并解析 /_AMapService 后的路径。
 * 只放行前端实际可能用到的接口, 其余一律拒绝, 避免代理被用来盗刷高德配额。
 */
export function resolveAmapProxyPath(pathname: string): { ok: true; host: string } | { ok: false } {
	const rule = AMAP_PROXY_RULES.find((r) => r.pattern.test(pathname));
	return rule ? { ok: true, host: rule.host } : { ok: false };
}
