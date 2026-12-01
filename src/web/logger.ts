/**
 * 结构化 JSON 日志 + 可选错误上报。
 *
 * - 每条日志一行 JSON, 便于采集 (Docker / journald / 云日志)
 * - 自动脱敏 key/token/secret/password/authorization/cookie 等字段, 长字符串截断
 * - ipForLog: 日志中的 IP 默认打掉最后一段, 降低个人信息暴露
 * - SENTRY_DSN: 若安装了 @sentry/node 则动态接入 (可选依赖, 不强制安装)
 * - ERROR_WEBHOOK_URL: 未安装 SDK 时把错误摘要 POST 到自建 webhook
 *
 * 日志级别: LOG_LEVEL=debug|info|warn|error (默认 info)
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
// 注意不要误伤 totalTokens / tokenCount 这类统计字段
const SENSITIVE_KEY = /^(authorization|cookie|password|passwd|secret|token|jscode|api[-_]?key|access[-_]?key|.*[-_](secret|token|key|password))$/i;
const MAX_STRING = 500;
const MAX_DEPTH = 6;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** 递归脱敏 + 截断; 保留数组/对象结构, 便于日志检索 */
export function redact(value: unknown, key = "", depth = 0): unknown {
	if (SENSITIVE_KEY.test(key)) return "[REDACTED]";
	if (typeof value === "string") return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
	if (value === undefined || value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (depth >= MAX_DEPTH) return "[TRUNCATED]";
	if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, "", depth + 1));
	if (value instanceof Error) {
		return { name: value.name, message: value.message, stack: redact(value.stack ?? "", "", depth + 1) };
	}
	if (isPlainObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(value)) {
			// 只保留可枚举的自有字段, 最多 50 个
			if (Object.keys(out).length >= 50) break;
			out[k] = redact(v, k, depth + 1);
		}
		return out;
	}
	return String(value);
}

export function levelEnabled(level: LogLevel): boolean {
	const configured = (process.env.LOG_LEVEL ?? "info").toLowerCase() as LogLevel;
	return LEVELS[level] >= (LEVELS[configured] ?? LEVELS.info);
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
	if (!levelEnabled(level)) return;
	const entry = {
		ts: new Date().toISOString(),
		level,
		event,
		...redact(fields) as Record<string, unknown>,
	};
	const line = JSON.stringify(entry);
	if (level === "error") console.error(line);
	else if (level === "warn") console.warn(line);
	else console.log(line);
}

export const logger = {
	debug: (event: string, fields?: Record<string, unknown>) => log("debug", event, fields),
	info: (event: string, fields?: Record<string, unknown>) => log("info", event, fields),
	warn: (event: string, fields?: Record<string, unknown>) => log("warn", event, fields),
	error: (event: string, fields?: Record<string, unknown>) => log("error", event, fields),
};

/** 日志用 IP: 保留前三段 IPv4 / 前 4 组 IPv6 */
export function ipForLog(ip: string | undefined): string {
	if (!ip) return "";
	if (ip.startsWith("::ffff:")) ip = ip.slice("::ffff:".length);
	if (ip.includes(":")) {
		const parts = ip.split(":");
		return parts.length > 4 ? `${parts.slice(0, 4).join(":")}:…` : ip;
	}
	const parts = ip.split(".");
	return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.x` : ip;
}

// ---------------- 错误上报 ----------------
type SentryLike = { init(options: unknown): void; captureException(err: unknown, ctx?: unknown): void };
let sentry: SentryLike | undefined;

/** 启动时调用一次; 没装 SDK 或未配置时静默跳过 */
export async function initErrorTracking(): Promise<void> {
	if (!process.env.SENTRY_DSN) return;
	try {
		// 用变量避免 TypeScript 在未安装可选依赖时解析失败
		const moduleName = "@sentry/node";
		const mod = (await import(moduleName)) as unknown as { init?: SentryLike["init"]; captureException?: SentryLike["captureException"] };
		if (!mod.init || !mod.captureException) throw new Error("Sentry API 不完整");
		mod.init({ dsn: process.env.SENTRY_DSN, tracesSampleRate: 0, environment: process.env.NODE_ENV ?? "production" });
		sentry = mod as SentryLike;
		logger.info("sentry_enabled");
	} catch {
		logger.warn("sentry_not_installed", { hint: "npm install @sentry/node 后重启, 或改用 ERROR_WEBHOOK_URL" });
	}
}

/** 上报异常; 不包含请求体、Cookie 或 Authorization */
export function captureException(err: unknown, context: Record<string, unknown> = {}): void {
	const safeContext = redact(context) as Record<string, unknown>;
	if (sentry) {
		try {
			sentry.captureException(err, { extra: safeContext });
			return;
		} catch {
			/* 落到 webhook */
		}
	}
	const url = process.env.ERROR_WEBHOOK_URL;
	if (!url) return;
	const payload = {
		ts: new Date().toISOString(),
		service: "travel-planner-agent",
		error: redact(err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err),
		context: safeContext,
	};
	void fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(payload),
		signal: AbortSignal.timeout(3_000),
	}).catch(() => {});
}
