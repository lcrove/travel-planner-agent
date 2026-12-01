/**
 * 开源版 Web UI 服务: npm run web  →  http://127.0.0.1:5180
 *
 * 定位: 单用户本地工具。没有账号、访客隔离、配额或多实例调度;
 * 多用户/登录/配额/分布式队列属于私有落地项目, 不在开源版中提供。
 *
 *   GET  /api/events        SSE: agent 事件 / 黑板变更 / 地图事件 (连接时先推送一次完整快照)
 *   GET  /api/snapshot      完整快照 (会话、黑板、对话记录、外部服务、地图状态、行程版本)
 *   POST /api/chat          { text }  发送一条用户消息 (同一时间只允许一个规划在跑)
 *   POST /api/abort         中止当前规划
 *   POST /api/new           新建会话
 *   GET  /api/sessions      会话列表
 *   POST /api/load          { id }  恢复会话
 *   GET  /api/config        前端配置 (高德 JS API Key、反馈链接等)
 *   GET  /api/health        健康检查
 *   GET  /_AMapService/*    高德 JS API 安全密钥代理: 仅 GET、仅白名单路径、同源、每 IP 限流
 *
 * 安全: 默认只监听 127.0.0.1; 服务持有 LLM / 高德密钥, 不应直接暴露到公网。
 * 需要多用户/公网能力请使用落地项目。
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { buildSpecialists, ORCHESTRATOR_TOOL_PATTERNS } from "../agents/index.js";
import { resolveModel } from "../config.js";
import { bus, type TravelEvent } from "../core/events.js";
import { TravelOrchestrator } from "../core/orchestrator.js";
import { cleanupExpiredData } from "../core/retention.js";
import { SessionStore } from "../core/session.js";
import { ToolRegistry } from "../integrations/registry.js";
import { createMockModel } from "../mock/mock-llm.js";
import { LOCAL_TOOLS } from "../tools/local.js";
import { STUB_TOOLS } from "../tools/stubs.js";
import { ItineraryTracker } from "./itinerary-tracker.js";
import { captureException, initErrorTracking, ipForLog, logger } from "./logger.js";
import {
	clientIp,
	isOriginAllowed,
	requestOrigin,
	requestOriginHeader,
	resolveAmapProxyPath,
	SlidingWindowRateLimiter,
} from "./security.js";

const PORT = Number(process.env.WEB_PORT) || 5180;
const HOST = process.env.WEB_HOST || "127.0.0.1";
const WEB_ROOT = resolve(process.cwd(), "web");
const mock = process.argv.includes("--mock");

const positiveInt = (name: string, fallback: number) => {
	const n = Number(process.env[name]);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const TRUST_PROXY = process.env.WEB_TRUST_PROXY === "1";
const ACCESS_LOG = process.env.WEB_ACCESS_LOG !== "0";
const ALLOWED_ORIGINS = (process.env.WEB_ALLOWED_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
const DATA_RETENTION_DAYS = positiveInt("DATA_RETENTION_DAYS", 30);
const USAGE_RETENTION_DAYS = positiveInt("USAGE_RETENTION_DAYS", 90);
const CLEANUP_INTERVAL_MS = positiveInt("CLEANUP_INTERVAL_MS", 6 * 60 * 60_000);
const amapLimiter = new SlidingWindowRateLimiter(
	positiveInt("AMAP_PROXY_RATE_LIMIT", 300),
	positiveInt("AMAP_PROXY_RATE_WINDOW_MS", 60_000),
);
const SECURITY_HEADERS: Record<string, string> = {
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "strict-origin-when-cross-origin",
	"permissions-policy": "camera=(), microphone=(), geolocation=()",
	"content-security-policy": [
		"default-src 'self'",
		// 高德 JS API 2.0 插件依赖 eval 与 javascript: 注入, 官方兼容性要求放开 unsafe-inline/eval
		"script-src 'self' 'unsafe-inline' 'unsafe-eval' https://webapi.amap.com https://*.amap.com",
		"style-src 'self' 'unsafe-inline' https://*.amap.com",
		"img-src 'self' data: blob: https://*.amap.com https://*.autonavi.com",
		"connect-src 'self' https://*.amap.com https://*.autonavi.com",
		"font-src 'self' data:",
		"worker-src 'self' blob:",
		"frame-src 'none'",
		"object-src 'none'",
		"base-uri 'self'",
		"form-action 'self'",
		"frame-ancestors 'none'",
	].join("; "),
};

/** 页面右上角反馈入口; 默认指向上游 Issue, 设为空字符串可隐藏 */
const FEEDBACK_URL = (() => {
	const raw = process.env.FEEDBACK_URL ?? "https://github.com/lcrove/travel-planner-agent/issues";
	if (!raw.trim()) return null;
	try {
		const u = new URL(raw.trim());
		return u.protocol === "http:" || u.protocol === "https:" ? u.href : null;
	} catch {
		return null;
	}
})();

await initErrorTracking();

// ---------------- 组装 multi-agent (单实例, 单用户) ----------------
const registry = new ToolRegistry().add(...LOCAL_TOOLS);
if (mock) registry.add(...STUB_TOOLS);
else await registry.loadConfig();

const model = mock ? createMockModel() : resolveModel();
const specialists = buildSpecialists(registry);
const store = new SessionStore(mock ? "sessions/.mock" : undefined);
const orchestrator = new TravelOrchestrator(model, specialists, registry.select(ORCHESTRATOR_TOOL_PATTERNS), store);
const tracker = new ItineraryTracker(() => orchestrator.state);

// 高德 JS API: Key 下发前端; 安全密钥只在服务端代理中使用
const AMAP_JS_KEY = process.env.AMAP_JS_KEY || process.env.AMAP_KEY || "";
const AMAP_SECURITY_KEY = process.env.AMAP_SECURITY_KEY || "";

// ---------------- 快照 ----------------
function transcript(messages: AgentMessage[]) {
	const out: { role: "user" | "assistant"; text: string }[] = [];
	for (const m of messages) {
		if (m.role === "user") {
			const text = typeof m.content === "string" ? m.content : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
			out.push({ role: "user", text });
		} else if (m.role === "assistant") {
			const text = m.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("");
			if (text.trim()) out.push({ role: "assistant", text });
		}
	}
	return out;
}

function snapshot() {
	return {
		session: { id: orchestrator.sessionId, title: orchestrator.title },
		model: `${model.provider}/${model.id}`,
		mock,
		running: orchestrator.running,
		runtime: orchestrator.runtime,
		trip: orchestrator.state.toJSON(),
		transcript: transcript(orchestrator.agent.state.messages),
		providers: registry.status,
		specialists: specialists.map((s) => ({ id: s.id, name: s.name, tools: s.tools.map((t) => t.name) })),
		versions: tracker.versions,
	};
}

// ---------------- SSE ----------------
const clients = new Set<ServerResponse>();
const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

bus.onEvent((e: TravelEvent) => {
	// 重置路线后清空地图版本, 避免旧版本继续显示
	if (e.type === "tool_result" && e.agent === "orchestrator" && e.tool === "reset_plan" && !e.isError) tracker.reset();
	for (const c of clients) {
		send(c, "travel", { ...e, sessionId: orchestrator.sessionId });
		// 黑板变更时附带最新黑板, 前端无需再拉取
		if (e.type === "state_update") send(c, "trip", orchestrator.state.toJSON());
	}
});

function broadcastSnapshot() {
	for (const c of clients) send(c, "snapshot", snapshot());
}

// ---------------- 路由 ----------------
async function body<T>(req: IncomingMessage): Promise<T> {
	let raw = "";
	for await (const chunk of req) {
		raw += chunk;
		if (raw.length > 1_000_000) throw new Error("请求体过大");
	}
	return (raw ? JSON.parse(raw) : {}) as T;
}

function json(res: ServerResponse, status: number, data: unknown) {
	res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
	res.end(JSON.stringify(data));
}

function isSecureRequest(req: IncomingMessage): boolean {
	const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
	if (proto) return proto === "https";
	return (req.socket as { encrypted?: boolean }).encrypted === true;
}

/** 所有响应统一加安全头; HSTS 只在 HTTPS 下发送 */
function applySecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
	if (isSecureRequest(req)) res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
}

const MIME: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".svg": "image/svg+xml",
};

async function serveStatic(res: ServerResponse, urlPath: string) {
	const rel = normalize(decodeURIComponent(urlPath === "/" ? "/index.html" : urlPath)).replace(/^([/\\])+/, "");
	const file = join(WEB_ROOT, rel);
	if (!file.startsWith(WEB_ROOT)) return json(res, 403, { error: "forbidden" });
	try {
		const content = await readFile(file);
		res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
		res.end(content);
	} catch {
		json(res, 404, { error: "not found" });
	}
}

/** 写接口 CSRF 校验: 浏览器跨站请求必须拒绝; 无 Origin 的非浏览器客户端放行 */
function writeOriginAllowed(req: IncomingMessage): boolean {
	if (req.headers["sec-fetch-site"] === "cross-site") return false;
	if (req.headers.origin === "null") return false;
	const origin = requestOriginHeader(req.headers);
	if (!origin) return true;
	return isOriginAllowed(origin, ALLOWED_ORIGINS);
}

/** 定时清理过期会话/转录/台账; 当前会话不删 */
function runRetentionCleanup() {
	void cleanupExpiredData({
		sessionsDir: store.dir,
		outputDir: resolve(process.cwd(), "output"),
		retentionDays: DATA_RETENTION_DAYS,
		usageRetentionDays: USAGE_RETENTION_DAYS,
		excludeSessionIds: [orchestrator.sessionId],
	})
		.then((result) => {
			if (result.sessions.length || result.stepDirs.length || result.usageFiles.length) {
				logger.info("retention_cleanup", {
					sessions: result.sessions.length,
					stepDirs: result.stepDirs.length,
					usageFiles: result.usageFiles.length,
				});
			}
		})
		.catch((err) => logger.error("retention_cleanup_failed", { error: err }));
}

const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://${HOST}`);
	const route = `${req.method} ${url.pathname}`;
	const requestId = randomUUID();
	const startedAt = Date.now();
	applySecurityHeaders(req, res);
	res.on("finish", () => {
		if (!ACCESS_LOG) return;
		logger.info("http_request", {
			requestId,
			method: req.method,
			path: url.pathname,
			status: res.statusCode,
			durationMs: Date.now() - startedAt,
			ip: ipForLog(clientIp(req, TRUST_PROXY)),
		});
	});
	try {
		// 写接口 CSRF 来源校验
		if (req.method === "POST" && url.pathname.startsWith("/api/") && !writeOriginAllowed(req)) {
			return json(res, 403, { error: "origin not allowed" });
		}

		switch (route) {
			case "GET /api/events": {
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
				send(res, "snapshot", snapshot());
				clients.add(res);
				req.on("close", () => clients.delete(res));
				return;
			}
			case "GET /api/snapshot":
				return json(res, 200, snapshot());
			case "POST /api/chat": {
				const { text } = await body<{ text?: string }>(req);
				if (!text?.trim()) return json(res, 400, { error: "消息为空" });
				if (orchestrator.running) return json(res, 409, { error: "正在规划中, 请等待完成或先中止" });
				// 异步执行, 进度通过 SSE 推送
				orchestrator.chat(text.trim()).catch((err) => {
					logger.error("plan_failed", { requestId, error: err });
					captureException(err, { requestId });
				});
				return json(res, 202, { ok: true });
			}
			case "POST /api/abort":
				orchestrator.abort();
				return json(res, 200, { ok: true });
			case "POST /api/new": {
				if (orchestrator.running) return json(res, 409, { error: "正在规划中" });
				await orchestrator.save();
				orchestrator.reset();
				tracker.reset();
				broadcastSnapshot();
				return json(res, 200, { ok: true });
			}
			case "GET /api/sessions":
				return json(res, 200, await store.list());
			case "POST /api/load": {
				if (orchestrator.running) return json(res, 409, { error: "正在规划中" });
				const { id } = await body<{ id?: string }>(req);
				if (!id) return json(res, 400, { error: "缺少会话 id" });
				let snap;
				try {
					snap = await store.load(id);
				} catch {
					return json(res, 404, { error: "会话不存在" });
				}
				await orchestrator.save();
				orchestrator.restore(snap);
				tracker.reset(); // 恢复的行程作为 v1
				broadcastSnapshot();
				return json(res, 200, { ok: true });
			}
			case "GET /api/config":
				return json(res, 200, {
					amapKey: AMAP_JS_KEY,
					// 配置了安全密钥时走服务端代理 (推荐); 否则前端不设置安全配置 (仅适用于旧版 Key)
					amapServiceHost: AMAP_SECURITY_KEY ? `${requestOrigin(req, `${HOST}:${PORT}`)}/_AMapService` : null,
					feedbackUrl: FEEDBACK_URL,
				});
			case "GET /api/health": {
				return json(res, 200, {
					ok: true,
					model: `${model.provider}/${model.id}`,
					mock,
					running: orchestrator.running,
					providers: registry.status.map((s) => ({ id: s.id, status: s.status })),
				});
			}
		}
		if (url.pathname.startsWith("/_AMapService/")) return proxyAmap(req, res, url);
		if (req.method === "GET" && !url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
		json(res, 404, { error: "not found" });
	} catch (err) {
		// 不向客户端泄露内部错误/堆栈, 只返回 requestId 供日志关联
		logger.error("request_failed", { requestId, method: req.method, path: url.pathname, error: err });
		captureException(err, { requestId, method: req.method, path: url.pathname });
		json(res, 500, { error: "服务器内部错误, 请稍后重试", requestId });
	}
});

setInterval(() => {
	for (const c of clients) c.write(": ping\n\n");
}, 15_000).unref();
setTimeout(runRetentionCleanup, 10_000).unref();
setInterval(runRetentionCleanup, CLEANUP_INTERVAL_MS).unref();

/**
 * 高德 JS API 安全密钥代理: 仅 GET、仅白名单路径、同源来源、每 IP 限流。
 *   /_AMapService/v4/map/styles → https://webapi.amap.com/v4/map/styles
 *   /_AMapService/v3/vectormap  → https://fmap01.amap.com/v3/vectormap
 *   /_AMapService/*             → https://restapi.amap.com/* (仅白名单路径)
 */
async function proxyAmap(req: IncomingMessage, res: ServerResponse, url: URL) {
	if (!AMAP_SECURITY_KEY) return json(res, 404, { error: "未配置 AMAP_SECURITY_KEY" });
	if (req.method !== "GET") {
		res.setHeader("allow", "GET");
		return json(res, 405, { error: "method not allowed" });
	}

	const path = url.pathname.slice("/_AMapService".length);
	// 高德 JS API 的日志上报用 JSONP 脚本加载; 直接返回空脚本, 避免 MIME/CSP 噪音与额外上游请求
	if (path.startsWith("/v3/log/")) {
		res.writeHead(204, { "content-type": "application/javascript; charset=utf-8" });
		return res.end();
	}
	const route = resolveAmapProxyPath(path);
	if (!route.ok) return json(res, 403, { error: "path not allowed" });

	// 只允许本站页面发起, 防止被第三方页面当作免费高德代理
	const browserOrigin = requestOriginHeader(req.headers);
	if (!isOriginAllowed(browserOrigin, ALLOWED_ORIGINS)) return json(res, 403, { error: "origin not allowed" });

	const ip = clientIp(req, TRUST_PROXY);
	if (!amapLimiter.allow(ip)) {
		res.setHeader("retry-after", String(Math.max(1, Math.ceil(amapLimiter.retryAfterMs(ip) / 1000))));
		return json(res, 429, { error: "请求过于频繁" });
	}

	const target = new URL(route.host + path + url.search);
	target.searchParams.set("jscode", AMAP_SECURITY_KEY);
	try {
		const upstream = await fetch(target, { method: "GET", signal: AbortSignal.timeout(15_000) });
		const headers: Record<string, string> = { "cache-control": "no-cache" };
		const type = upstream.headers.get("content-type") ?? "application/octet-stream";
		// 高德 serviceHost 会把带 callback 的 JSONP 响应标成 application/json;
		// 浏览器 (nosniff/CSP) 会拒绝执行, 这里按脚本 MIME 返回
		const wantsJsonp = Boolean(url.searchParams.get("callback")) && /json/i.test(type);
		headers["content-type"] = wantsJsonp ? "application/javascript; charset=utf-8" : type;
		res.writeHead(upstream.status, headers);
		res.end(Buffer.from(await upstream.arrayBuffer()));
	} catch (err) {
		logger.error("amap_proxy_failed", { path: url.pathname, ip: ipForLog(ip), error: err });
		captureException(err, { path: url.pathname });
		json(res, 502, { error: "高德代理暂时不可用, 请稍后重试" });
	}
}

server.listen(PORT, HOST, () => {
	console.log(`🧳 旅游规划 Web UI (开源单用户版): http://${HOST}:${PORT}  (model: ${model.provider}/${model.id}${mock ? ", mock" : ""})`);
	console.log(`   数据保留: 会话/转录 ${DATA_RETENTION_DAYS} 天, 用量台账 ${USAGE_RETENTION_DAYS} 天`);
	for (const s of registry.status) console.log(`   ${s.id}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
	console.log(
		`   高德 JS API: ${AMAP_JS_KEY ? "已配置" : "未配置 AMAP_JS_KEY, 地图不可用"}${AMAP_JS_KEY ? (AMAP_SECURITY_KEY ? " (安全密钥经服务端代理)" : " (未配置 AMAP_SECURITY_KEY, 新版 Key 需要)") : ""}`,
	);
});

async function shutdown() {
	orchestrator.markInterrupted();
	await orchestrator.save().catch(() => {});
	await registry.close().catch(() => {});
	process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
