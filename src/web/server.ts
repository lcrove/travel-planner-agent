/**
 * Web UI 服务: npm run web  →  http://127.0.0.1:5180
 *
 *   GET  /api/events        SSE: 当前访客的 agent 事件 / 黑板变更 / 地图事件 (连接时先推送一次完整快照)
 *   GET  /api/snapshot      当前访客的完整快照 (会话、黑板、对话记录、外部服务、地图状态、行程版本)
 *   POST /api/chat          { text }  发送一条用户消息 (全局并发上限 + FIFO 排队; 每访客同时只能有 1 个)
 *   POST /api/abort         中止当前访客的规划
 *   POST /api/new           为当前访客新建会话
 *   GET  /api/sessions      当前访客的会话列表
 *   GET  /api/usage         当前访客 / IP 的今日配额与用量
 *   POST /api/load          { id }  恢复会话 (校验归属)
 *   GET  /api/config        前端配置 (高德 JS API Key 等)
 *   GET  /_AMapService/*    高德 JS API 安全密钥代理: 仅 GET、仅白名单路径、仅同源来源、每 IP 限流; 转发时附加 jscode
 *
 * 多会话隔离: 每个访客用 HttpOnly Cookie 标识, 拥有独立的 orchestrator / 事件总线 / 行程版本;
 * 快照中记录 ownerId, 会话列表与加载都按归属过滤。闲置 30 分钟或达到实例上限后回收。
 *
 * 地图: 前端直接加载高德 JS API 2.0 渲染, 根据 SSE 中的工具调用事件实时绘制路线/地点,
 *       根据 plan 事件 (行程版本) 绘制每日路线并对比变化。
 * 默认只监听 127.0.0.1: 服务持有 LLM / 高德的 key, 不应直接暴露到局域网。
 * 容器部署时通过 WEB_HOST=0.0.0.0 监听容器网卡, 并把端口映射限制在宿主机 127.0.0.1。
 */
import "dotenv/config";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import { buildSpecialists, ORCHESTRATOR_TOOL_PATTERNS } from "../agents/index.js";
import { resolveModel } from "../config.js";
import { TravelEventBus, type TravelEvent } from "../core/events.js";
import { TravelOrchestrator } from "../core/orchestrator.js";
import { cleanupExpiredData } from "../core/retention.js";
import { SessionStore } from "../core/session.js";
import { ToolRegistry } from "../integrations/registry.js";
import { createMockModel } from "../mock/mock-llm.js";
import { LOCAL_TOOLS } from "../tools/local.js";
import { STUB_TOOLS } from "../tools/stubs.js";
import { ItineraryTracker } from "./itinerary-tracker.js";
import { captureException, initErrorTracking, ipForLog, logger } from "./logger.js";
import { PlanScheduler } from "./plan-scheduler.js";
import { QuotaManager } from "./quota.js";
import {
	basicAuthOk,
	clientIp,
	isDirectLocalRequest,
	isOriginAllowed,
	parseCookies,
	requestOrigin,
	requestOriginHeader,
	resolveAmapProxyPath,
	serializeCookie,
	SlidingWindowRateLimiter,
} from "./security.js";
import { canAccessSession, WebSessionManager, type VisitorSession } from "./session-manager.js";

const PORT = Number(process.env.WEB_PORT) || 5180;
const HOST = process.env.WEB_HOST || "127.0.0.1";
const WEB_ROOT = resolve(process.cwd(), "web");
const mock = process.argv.includes("--mock");

const positiveInt = (name: string, fallback: number) => {
	const n = Number(process.env[name]);
	return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
};
const nonNegativeNumber = (name: string, fallback: number) => {
	const n = Number(process.env[name]);
	return Number.isFinite(n) && n >= 0 ? n : fallback;
};
const TRUST_PROXY = process.env.WEB_TRUST_PROXY === "1";
const FORCE_SECURE_COOKIE = process.env.WEB_COOKIE_SECURE === "1";
const ALLOWED_ORIGINS = (process.env.WEB_ALLOWED_ORIGINS ?? "")
	.split(",")
	.map((s) => s.trim())
	.filter(Boolean);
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
const VISITOR_COOKIE = "tp_visitor";
const VISITOR_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECURITY_HEADERS: Record<string, string> = {
	"x-content-type-options": "nosniff",
	"x-frame-options": "DENY",
	"referrer-policy": "strict-origin-when-cross-origin",
	"permissions-policy": "camera=(), microphone=(), geolocation=()",
	"content-security-policy": [
		"default-src 'self'",
		// 高德 JS API 2.0: 脚本、样式、瓦片、worker
		"script-src 'self' https://webapi.amap.com https://*.amap.com",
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
const SESSION_IDLE_MS = positiveInt("WEB_SESSION_IDLE_MS", 30 * 60_000);
const MAX_SESSIONS = positiveInt("WEB_MAX_SESSIONS", 100);
const DATA_RETENTION_DAYS = positiveInt("DATA_RETENTION_DAYS", 30);
const USAGE_RETENTION_DAYS = positiveInt("USAGE_RETENTION_DAYS", 90);
const CLEANUP_INTERVAL_MS = positiveInt("CLEANUP_INTERVAL_MS", 6 * 60 * 60_000);
const MAX_CONCURRENT_PLANS = positiveInt("MAX_CONCURRENT_PLANS", 2);
const MAX_QUEUED_PLANS = positiveInt("MAX_QUEUED_PLANS", 50);
const PLAN_TIMEOUT_MS = positiveInt("PLAN_TIMEOUT_MS", 10 * 60_000);
const amapLimiter = new SlidingWindowRateLimiter(
	positiveInt("AMAP_PROXY_RATE_LIMIT", 300),
	positiveInt("AMAP_PROXY_RATE_WINDOW_MS", 60_000),
);
const writeLimiter = new SlidingWindowRateLimiter(
	positiveInt("WEB_WRITE_RATE_LIMIT", 30),
	positiveInt("WEB_WRITE_RATE_WINDOW_MS", 60_000),
);
const DAILY_PLANS_PER_VISITOR = nonNegativeNumber("DAILY_PLANS_PER_VISITOR", 3);
const DAILY_PLANS_PER_IP = nonNegativeNumber("DAILY_PLANS_PER_IP", 5);
const DAILY_TOKEN_BUDGET = nonNegativeNumber("DAILY_TOKEN_BUDGET", 0);
const DAILY_COST_BUDGET = nonNegativeNumber("DAILY_COST_BUDGET", 0);
const quota = new QuotaManager({
	plansPerVisitorPerDay: DAILY_PLANS_PER_VISITOR,
	plansPerIpPerDay: DAILY_PLANS_PER_IP,
	dailyTokenBudget: DAILY_TOKEN_BUDGET,
	dailyCostBudget: DAILY_COST_BUDGET,
});
// 访问门禁 (内测过渡方案): 设置后全站 HTTP Basic Auth, 仅 /api/health 豁免 (Docker HEALTHCHECK)
const AUTH_USER = process.env.WEB_AUTH_USER ?? "";
const AUTH_PASS = process.env.WEB_AUTH_PASS ?? "";
if (Boolean(AUTH_USER) !== Boolean(AUTH_PASS)) throw new Error("WEB_AUTH_USER 与 WEB_AUTH_PASS 必须同时设置");
const AUTH_ENABLED = Boolean(AUTH_USER && AUTH_PASS);
const ACCESS_LOG = process.env.WEB_ACCESS_LOG !== "0";

await initErrorTracking();

// ---------------- 组装 multi-agent (共享的无状态部分) ----------------
const registry = new ToolRegistry().add(...LOCAL_TOOLS);
if (mock) registry.add(...STUB_TOOLS);
else await registry.loadConfig();

const model = mock ? createMockModel() : resolveModel();
const specialists = buildSpecialists(registry);
const store = new SessionStore(mock ? "sessions/.mock" : undefined);
const orchestratorTools = registry.select(ORCHESTRATOR_TOOL_PATTERNS);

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

function snapshot(session: VisitorSession) {
	const { orchestrator, tracker } = session;
	return {
		session: { id: orchestrator.sessionId, title: orchestrator.title },
		model: `${model.provider}/${model.id}`,
		mock,
		running: orchestrator.running,
		/** idle | running | completed | aborted | error | interrupted */
		runtime: orchestrator.runtime,
		trip: orchestrator.state.toJSON(),
		transcript: transcript(orchestrator.agent.state.messages),
		providers: registry.status,
		specialists: specialists.map((s) => ({ id: s.id, name: s.name, tools: s.tools.map((t) => t.name) })),
		versions: tracker.versions,
		queue: scheduler.queueInfo(session.visitorId),
	};
}

// ---------------- 访客会话 ----------------
const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

function createVisitorSession(visitorId: string): VisitorSession {
	const eventBus = new TravelEventBus();
	const orchestrator = new TravelOrchestrator(model, specialists, orchestratorTools, store, {
		bus: eventBus,
		ownerId: visitorId,
	});
	const tracker = new ItineraryTracker(() => orchestrator.state, eventBus);
	const clients = new Set<ServerResponse>();
	const session: VisitorSession = {
		visitorId,
		bus: eventBus,
		orchestrator,
		tracker,
		clients,
		lastActiveAt: Date.now(),
		dispose: () => {},
	};

	let disposed = false;
	const unsubscribe = eventBus.onEvent((e: TravelEvent) => {
		session.lastActiveAt = Date.now();
		// 重置路线后清空地图版本, 避免旧版本继续显示
		if (e.type === "tool_result" && e.agent === "orchestrator" && e.tool === "reset_plan" && !e.isError) tracker.reset();
		for (const c of clients) {
			// 附带 sessionId, 便于排查串号; 前端可忽略
			send(c, "travel", { ...e, sessionId: orchestrator.sessionId });
			// 黑板变更时附带最新黑板, 前端无需再拉取
			if (e.type === "state_update") send(c, "trip", orchestrator.state.toJSON());
		}
	});
	session.dispose = () => {
		if (disposed) return;
		disposed = true;
		unsubscribe();
		tracker.dispose();
	};
	return session;
}

const scheduler = new PlanScheduler({
	maxConcurrent: MAX_CONCURRENT_PLANS,
	maxQueued: MAX_QUEUED_PLANS,
	timeoutMs: PLAN_TIMEOUT_MS,
	start: (plan) => plan.session.orchestrator.chat(plan.text),
	notify: (session, position, waiting) => {
		for (const c of session.clients) {
			send(c, "travel", { type: "queue", position, waiting, sessionId: session.orchestrator.sessionId });
		}
	},
	onTimeout: (session) =>
		logger.warn("plan_timeout", {
			sessionId: session.orchestrator.sessionId,
			visitorId: session.visitorId,
			timeoutMs: PLAN_TIMEOUT_MS,
		}),
	onFinish: (plan, info) => {
		void quota
			.recordUsage({
				sessionId: plan.session.orchestrator.sessionId,
				visitorId: plan.session.visitorId,
				ip: plan.ip,
				provider: model.provider,
				model: model.id,
				durationMs: info.durationMs,
				usage: plan.session.orchestrator.lastChatUsage,
			})
			.catch((err) => logger.error("usage_record_failed", { error: err }));
	},
	onError: (err, session) => {
		logger.error("plan_failed", { sessionId: session.orchestrator.sessionId, visitorId: session.visitorId, error: err });
		captureException(err, { sessionId: session.orchestrator.sessionId, visitorId: session.visitorId });
	},
});

const manager = new WebSessionManager(createVisitorSession, {
	idleMs: SESSION_IDLE_MS,
	maxSessions: MAX_SESSIONS,
	isBusy: (session) => scheduler.isBusy(session.visitorId),
	onRemove: (session) => scheduler.cancel(session.visitorId),
});

function broadcastSnapshot(session: VisitorSession) {
	for (const c of session.clients) send(c, "snapshot", snapshot(session));
}

/** 定时清理过期会话/转录/台账; 正在使用的会话不删 */
function runRetentionCleanup() {
	const active = new Set([...manager.all()].map((s) => s.orchestrator.sessionId));
	void cleanupExpiredData({
		sessionsDir: store.dir,
		outputDir: resolve(process.cwd(), "output"),
		retentionDays: DATA_RETENTION_DAYS,
		usageRetentionDays: USAGE_RETENTION_DAYS,
		excludeSessionIds: active,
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

function isSecureRequest(req: IncomingMessage): boolean {
	if (FORCE_SECURE_COOKIE) return true;
	const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim().toLowerCase();
	if (proto) return proto === "https";
	return (req.socket as { encrypted?: boolean }).encrypted === true;
}

/** 所有响应统一加安全头; HSTS 只在 HTTPS 下发送 (HTTP 下浏览器也会忽略) */
function applySecurityHeaders(req: IncomingMessage, res: ServerResponse): void {
	for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
	if (isSecureRequest(req)) res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
}

/** 写接口 CSRF 校验: 浏览器跨站请求必须拒绝; 无 Origin 的非浏览器客户端放行 */
function writeOriginAllowed(req: IncomingMessage): boolean {
	if (req.headers["sec-fetch-site"] === "cross-site") return false;
	// 沙箱 iframe / 非 http(s) 页面会发送 Origin: null, 不能当作无 Origin 放行
	if (req.headers.origin === "null") return false;
	const origin = requestOriginHeader(req.headers);
	if (!origin) return true;
	return isOriginAllowed(origin, ALLOWED_ORIGINS);
}

/** 解析或下发访客 Cookie; 只接受服务端生成的 UUID, 防止外部任意指定访客 id */
function ensureVisitor(req: IncomingMessage, res: ServerResponse): string {
	const cookies = parseCookies(req.headers.cookie);
	const existing = cookies[VISITOR_COOKIE];
	if (existing && VISITOR_ID_RE.test(existing)) return existing;
	const id = randomUUID();
	res.setHeader("set-cookie", serializeCookie(VISITOR_COOKIE, id, { secure: isSecureRequest(req), sameSite: "Lax" }));
	return id;
}

function sessionFor(visitorId: string, res: ServerResponse): VisitorSession | undefined {
	const session = manager.getOrCreate(visitorId);
	if (!session) {
		json(res, 503, { error: "服务繁忙, 请稍后再试" });
		return undefined;
	}
	return session;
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

const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", `http://${HOST}`);
	const route = `${req.method} ${url.pathname}`;
	const requestId = randomUUID();
	const startedAt = Date.now();
	let logVisitorId: string | undefined;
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
			visitorId: logVisitorId,
		});
	});
	try {
		// 访问门禁: 仅健康检查豁免, 便于容器/负载均衡探活
		if (AUTH_ENABLED && !(req.method === "GET" && url.pathname === "/api/health")) {
			if (!basicAuthOk(req.headers.authorization, AUTH_USER, AUTH_PASS)) {
				res.setHeader("www-authenticate", 'Basic realm="travel-planner", charset="UTF-8"');
				return json(res, 401, { error: "unauthorized" });
			}
		}

		// 只有页面/API/地图代理需要访客身份; 静态资源不创建会话
		const needsVisitor = url.pathname === "/" || url.pathname.startsWith("/api/") || url.pathname.startsWith("/_AMapService/");
		const visitorId = needsVisitor ? ensureVisitor(req, res) : "";
		logVisitorId = visitorId || undefined;

		// 写接口: CSRF 来源校验 + 按 IP 限流 (读接口不限制, SSE/轮询需要)
		if (req.method === "POST" && url.pathname.startsWith("/api/")) {
			if (!writeOriginAllowed(req)) return json(res, 403, { error: "origin not allowed" });
			const ip = clientIp(req, TRUST_PROXY);
			if (!writeLimiter.allow(ip)) {
				res.setHeader("retry-after", String(Math.max(1, Math.ceil(writeLimiter.retryAfterMs(ip) / 1000))));
				return json(res, 429, { error: "请求过于频繁, 请稍后再试" });
			}
		}

		switch (route) {
			case "GET /api/events": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
				send(res, "snapshot", snapshot(session));
				session.clients.add(res);
				req.on("close", () => session.clients.delete(res));
				return;
			}
			case "GET /api/snapshot": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				return json(res, 200, snapshot(session));
			}
			case "POST /api/chat": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				const { text } = await body<{ text?: string }>(req);
				if (!text?.trim()) return json(res, 400, { error: "消息为空" });
				if (session.orchestrator.running) return json(res, 409, { error: "正在规划中, 请等待完成或先中止" });
				const ip = clientIp(req, TRUST_PROXY);
				const allowance = quota.check(visitorId, ip);
				if (!allowance.ok) {
					const status = allowance.reason === "token_budget" || allowance.reason === "cost_budget" ? 503 : 429;
					return json(res, status, { error: allowance.message, code: allowance.reason });
				}
				const queued = scheduler.enqueue(session, text.trim(), ip);
				if (!queued.ok) {
					const error = queued.reason === "busy" ? "该会话已有规划在运行或排队, 请等待完成或先中止" : "排队人数已满, 请稍后再试";
					return json(res, queued.reason === "busy" ? 409 : 503, { error });
				}
				quota.recordStart(visitorId, ip);
				return json(res, 202, { ok: true, queued: queued.position > 0, position: queued.position, waiting: queued.waiting });
			}
			case "POST /api/abort": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				const wasRunning = session.orchestrator.running;
				const state = scheduler.cancel(visitorId);
				if (wasRunning || state === "active") session.orchestrator.abort();
				return json(res, 200, { ok: true, aborted: wasRunning || state === "active", dequeued: state === "queued" });
			}
			case "POST /api/new": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				if (session.orchestrator.running || scheduler.isBusy(visitorId)) return json(res, 409, { error: "正在规划或排队中" });
				await session.orchestrator.save();
				session.orchestrator.reset();
				session.tracker.reset();
				broadcastSnapshot(session);
				return json(res, 200, { ok: true });
			}
			case "GET /api/sessions": {
				const list = await store.list({ ownerId: visitorId, includeUnowned: isDirectLocalRequest(req) });
				return json(res, 200, list);
			}
			case "GET /api/usage":
				// 当前访客 / IP 的今日配额与用量
				return json(res, 200, quota.usageFor(visitorId, clientIp(req, TRUST_PROXY)));
			case "POST /api/load": {
				const session = sessionFor(visitorId, res);
				if (!session) return;
				if (session.orchestrator.running || scheduler.isBusy(visitorId)) return json(res, 409, { error: "正在规划或排队中" });
				const { id } = await body<{ id?: string }>(req);
				if (!id) return json(res, 400, { error: "缺少会话 id" });
				let snap;
				try {
					snap = await store.load(id);
				} catch {
					return json(res, 404, { error: "会话不存在" });
				}
				if (!canAccessSession(snap.ownerId, visitorId, isDirectLocalRequest(req))) return json(res, 403, { error: "无权访问该会话" });
				await session.orchestrator.save();
				session.orchestrator.restore(snap);
				session.tracker.reset(); // 恢复的行程作为 v1
				broadcastSnapshot(session);
				return json(res, 200, { ok: true });
			}
			case "GET /api/config":
				return json(res, 200, {
					amapKey: AMAP_JS_KEY,
					// 配置了安全密钥时走服务端代理 (推荐); 否则前端不设置安全配置 (仅适用于旧版 Key)
					// 用请求的 Host 拼代理地址: 容器 / 反向代理 / 自定义端口下浏览器仍能访问
					amapServiceHost: AMAP_SECURITY_KEY ? `${requestOrigin(req, `${HOST}:${PORT}`)}/_AMapService` : null,
					feedbackUrl: FEEDBACK_URL,
				});
			case "GET /api/health": {
				// 轻量健康检查 (容器 HEALTHCHECK 使用), 不含行程快照
				let running = 0;
				for (const s of manager.all()) if (s.orchestrator.running) running++;
				return json(res, 200, {
					ok: true,
					model: `${model.provider}/${model.id}`,
					mock,
					running: running > 0,
					runningPlans: running,
					activePlans: scheduler.activeCount,
					queuedPlans: scheduler.queuedCount,
					sessions: manager.size,
					quota: quota.global(),
					providers: registry.status.map((s) => ({ id: s.id, status: s.status })),
				});
			}
		}
		if (url.pathname.startsWith("/_AMapService/")) return proxyAmap(req, res, url);
		if (req.method === "GET" && !url.pathname.startsWith("/api/")) return serveStatic(res, url.pathname);
		json(res, 404, { error: "not found" });
	} catch (err) {
		// 不向客户端泄露内部错误/堆栈, 只返回 requestId 供日志关联
		logger.error("request_failed", {
			requestId,
			method: req.method,
			path: url.pathname,
			visitorId: logVisitorId,
			error: err,
		});
		captureException(err, { requestId, method: req.method, path: url.pathname, visitorId: logVisitorId });
		json(res, 500, { error: "服务器内部错误, 请稍后重试", requestId });
	}
});

// 心跳 + 空闲会话清理
setInterval(() => {
	for (const session of manager.all()) {
		for (const c of session.clients) c.write(": ping\n\n");
		// 仍有打开中的 SSE 连接视为活跃, 避免用户只是挂着页面就被回收
		if (session.clients.size > 0) session.lastActiveAt = Date.now();
	}
}, 15_000).unref();
setInterval(() => manager.sweep(), Math.min(60_000, SESSION_IDLE_MS)).unref();
setTimeout(runRetentionCleanup, 10_000).unref();
setInterval(runRetentionCleanup, CLEANUP_INTERVAL_MS).unref();

/**
 * 高德 JS API 安全密钥代理 (官方推荐方式, 对应其 nginx 配置示例):
 *   /_AMapService/v4/map/styles → https://webapi.amap.com/v4/map/styles
 *   /_AMapService/v3/vectormap  → https://fmap01.amap.com/v3/vectormap
 *   /_AMapService/*             → https://restapi.amap.com/* (仅白名单路径)
 * 转发时追加 jscode=安全密钥。
 */
async function proxyAmap(req: IncomingMessage, res: ServerResponse, url: URL) {
	if (!AMAP_SECURITY_KEY) return json(res, 404, { error: "未配置 AMAP_SECURITY_KEY" });
	if (req.method !== "GET") {
		res.setHeader("allow", "GET");
		return json(res, 405, { error: "method not allowed" });
	}

	const path = url.pathname.slice("/_AMapService".length);
	const route = resolveAmapProxyPath(path);
	if (!route.ok) return json(res, 403, { error: "path not allowed" });

	// 只允许本站页面发起, 防止被第三方页面当作免费高德代理
	const browserOrigin = requestOriginHeader(req.headers);
	if (!isOriginAllowed(browserOrigin, ALLOWED_ORIGINS)) return json(res, 403, { error: "origin not allowed" });

	// 每 IP 限流: 地图瓦片/路线请求会突发, 默认 300 次/分钟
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
		const type = upstream.headers.get("content-type");
		if (type) headers["content-type"] = type;
		res.writeHead(upstream.status, headers);
		res.end(Buffer.from(await upstream.arrayBuffer()));
	} catch (err) {
		logger.error("amap_proxy_failed", { path: url.pathname, ip: ipForLog(ip), error: err });
		captureException(err, { path: url.pathname });
		json(res, 502, { error: "高德代理暂时不可用, 请稍后重试" });
	}
}

server.listen(PORT, HOST, () => {
	console.log(`🧳 旅游规划 Web UI: http://${HOST}:${PORT}  (model: ${model.provider}/${model.id}${mock ? ", mock" : ""})`);
	console.log(`   多会话: 每访客独立 orchestrator/事件总线; 空闲 ${Math.round(SESSION_IDLE_MS / 60_000)} 分钟回收, 上限 ${MAX_SESSIONS}`);
	console.log(`   规划调度: 并发上限 ${MAX_CONCURRENT_PLANS}, 排队上限 ${MAX_QUEUED_PLANS}, 单次超时 ${Math.round(PLAN_TIMEOUT_MS / 60_000)} 分钟`);
	console.log(
		`   配额: 每访客 ${DAILY_PLANS_PER_VISITOR || "不限"} 次/天, 每 IP ${DAILY_PLANS_PER_IP || "不限"} 次/天; token 预算 ${DAILY_TOKEN_BUDGET || "不限"}, 费用预算 ${DAILY_COST_BUDGET ? `$${DAILY_COST_BUDGET}` : "不限"}`,
	);
	console.log(
		`   访问门禁: ${AUTH_ENABLED ? `Basic Auth (用户 ${AUTH_USER}, /api/health 豁免)` : "未启用 (公网部署请设置 WEB_AUTH_USER / WEB_AUTH_PASS)"}`,
	);
	console.log(`   数据保留: 会话/转录 ${DATA_RETENTION_DAYS} 天, 用量台账 ${USAGE_RETENTION_DAYS} 天; 每 ${Math.round(CLEANUP_INTERVAL_MS / 3_600_000)} 小时清理`);
	for (const s of registry.status) console.log(`   ${s.id}: ${s.status}${s.reason ? ` (${s.reason})` : ""}`);
	console.log(
		`   高德 JS API: ${AMAP_JS_KEY ? "已配置" : "未配置 AMAP_JS_KEY, 地图不可用"}${AMAP_JS_KEY ? (AMAP_SECURITY_KEY ? " (安全密钥经服务端代理)" : " (未配置 AMAP_SECURITY_KEY, 新版 Key 需要)") : ""}`,
	);
});

async function shutdown() {
	const sessions = [...manager.all()];
	// 先标记中断再保存, 重启后用户能明确知道上次规划没有正常结束
	for (const session of sessions) session.orchestrator.markInterrupted();
	await Promise.all(sessions.map((s) => s.orchestrator.save().catch(() => {})));
	manager.disposeAll();
	scheduler.dispose();
	await registry.close().catch(() => {});
	process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
